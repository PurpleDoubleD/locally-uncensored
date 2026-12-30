/**
 * A204 and A205 (Discord, 30.12.2026, LU 3.1.9): a picture asked for in the
 * chat has to come from the model picked in Create and at the size set there.
 * The reporter had 1440 x 2560 in Create and got 1024 x 1024.
 *
 * The real tool, the real model gate, the real hand-off and the real Create
 * store. Only ComfyUI is a stand-in, and what reaches its builder is read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const io = vi.hoisted(() => ({
  conversations: [] as Array<{ id: string; messages: Array<Record<string, unknown>> }>,
  folders: { input: new Map<string, Uint8Array>(), output: new Map<string, Uint8Array>() },
  uploads: [] as string[],
  built: [] as Array<Record<string, unknown>>,
  submitted: 0,
  abandoned: [] as string[],
  history: (_id: string): unknown => null,
  status: { running: true, found: true } as Record<string, unknown>,
  imageModels: [{ name: 'flux1-schnell-fp8.safetensors', type: 'flux' }] as Array<{ name: string; type: string }>,
  videoModels: [{ name: 'wan2.2_ti2v_5B_fp16.safetensors', type: 'wan22' }] as Array<{ name: string; type: string }>,
  graphs: [] as unknown[],
  started: 0,
}))

vi.mock('../../backend', async (orig) => ({
  ...(await orig<typeof import('../../backend')>()),
  backendCall: vi.fn(async (cmd: string) => {
    if (cmd === 'start_comfyui') { io.started += 1; io.status = { running: true, found: true }; return null }
    return cmd === 'comfyui_status' ? io.status : null
  }),
  localFetch: vi.fn(async () => { throw new Error('no ollama here') }),
  isOllamaLocal: () => false,
  isTauri: () => false,
}))
vi.mock('../../agents/sub-agent', () => ({
  DELEGATE_TASK_TOOL_DEF: { name: 'delegate_task', description: '', category: 'system', inputSchema: {} },
  buildDelegateExecutor: () => async () => 'stub',
}))
vi.mock('../../../lib/workflow-engine', () => ({ WorkflowEngine: class {} }))
vi.mock('../../mlx-image', async (orig) => ({
  ...(await orig<typeof import('../../mlx-image')>()),
  isMlxImageHost: () => false,
}))
vi.mock('../../../stores/chatStore', () => ({
  useChatStore: { getState: () => ({ conversations: io.conversations, activeConversationId: 'c1' }) },
}))
vi.mock('../../comfyui-ws', () => ({
  comfyWS: { on: () => () => {}, connect: () => Promise.resolve(), connected: false },
  CLIENT_ID: 'lu-test-client',
}))
vi.mock('../../comfyui-nodes', async (orig) => ({
  ...(await orig<typeof import('../../comfyui-nodes')>()),
  getModelCapabilities: async () => null,
}))
vi.mock('../../dynamic-workflow', async (orig) => ({
  ...(await orig<typeof import('../../dynamic-workflow')>()),
  buildDynamicWorkflow: async (params: Record<string, unknown>) => { io.built.push(params); return { '1': { class_type: 'X', inputs: {} } } },
}))
vi.mock('../../comfyui', async (orig) => {
  const real = await orig<typeof import('../../comfyui')>()
  return {
    ...real,
    getImageModels: async () => io.imageModels,
    getVideoModels: async () => io.videoModels,
    detectVideoBackend: async () => 'wan',
    getSystemVRAM: async () => 24,
    submitWorkflow: async (graph: unknown) => { io.graphs.push(graph); io.submitted += 1; return `prompt-${io.submitted}` },
    getHistory: async (id: string) => io.history(id),
    checkComfyConnection: async () => true,
    abandonPrompt: async (id: string) => { io.abandoned.push(id) },
    freeMemory: async () => {},
    sweepOrphanedLuJobs: async () => {},
    isPromptQueued: async () => true,
    buildTxt2VidWorkflow: async (params: Record<string, unknown>) => { io.built.push(params); return {} },
  }
})

import { registerBuiltinTools } from '../builtin-tools'
import { ToolRegistry } from '../tool-registry'
import type { AgentRunContext } from '../../agent-context'
import { __resetGenerationStateForTests } from '../../vram-handoff'
import { useCreateStore } from '../../../stores/createStore'
import { useWorkflowStore } from '../../../stores/workflowStore'
import { useModelPickStore } from '../../../stores/modelPickStore'
import { generateMediaForRemote } from '../builtin-tools'

const registry = new ToolRegistry()
registerBuiltinTools(registry)
const run = { token: 't', chatId: null, conversationId: 'c1', workspace: null, artifactMode: false, readOnlyShellTurn: false, mode: null } as unknown as AgentRunContext


/** ComfyUI's answer for a finished prompt with one output file. */
function finished(filename: string, subfolder = '') {
  return { status: { completed: true, status_str: 'success' }, outputs: { '9': { images: [{ filename, subfolder, type: 'output' }] } } }
}

function fakeComfy() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost:8188')
    if (url.pathname.endsWith('/upload/image') && init?.method === 'POST') {
      const file = (init.body as FormData).get('image') as File
      io.folders.input.set(file.name, new Uint8Array(await file.arrayBuffer()))
      io.uploads.push(file.name)
      return new Response(JSON.stringify({ name: file.name, subfolder: '', type: 'input' }))
    }
    if (url.pathname.endsWith('/view')) {
      const folder = url.searchParams.get('type') as 'input' | 'output'
      const sub = url.searchParams.get('subfolder') ?? ''
      const key = sub ? `${sub}/${url.searchParams.get('filename')}` : url.searchParams.get('filename') ?? ''
      const bytes = io.folders[folder]?.get(key)
      return bytes ? new Response(new Blob([bytes as BlobPart], { type: 'image/png' })) : new Response('Not Found', { status: 404 })
    }
    return new Response('Not Found', { status: 404 })
  })
}

beforeEach(() => {
  __resetGenerationStateForTests()
  io.folders.input.clear()
  io.folders.output.clear()
  io.uploads.length = 0
  io.built.length = 0
  io.submitted = 0
  io.abandoned.length = 0
  io.history = () => finished('LU_00002_.png')
  io.status = { running: true, found: true }
  io.graphs.length = 0
  io.started = 0
  io.conversations = [{ id: 'c1', messages: [{ role: 'user', content: 'hi' }] }]
  io.imageModels = [
    { name: 'aOldest_sdxl.safetensors', type: 'sdxl' },
    { name: 'picked_sdxl.safetensors', type: 'sdxl' },
    { name: 'v1-5-pruned.safetensors', type: 'sd15' },
  ]
  io.videoModels = [
    { name: 'wan2.1_t2v_1.3B.safetensors', type: 'wan' },
    { name: 'wan2.2_ti2v_5B_fp16.safetensors', type: 'wan22' },
  ]
  // Create: a local image tab with a picked model, then the user's own size.
  const create = useCreateStore.getState()
  useCreateStore.setState({ backend: 'local', seed: -1, negativePrompt: '', batchSize: 1 })
  create.setIntent('image')
  create.setImageModel('picked_sdxl.safetensors', 'sdxl')
  create.setSize(1440, 2560)
  vi.stubGlobal('fetch', fakeComfy())
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1024, height: 768, close() {} }))
})


const make = async (args: Record<string, unknown>) => {
  const out = await registry.execute('image_generate', { prompt: 'a lighthouse', ...args }, 1, run)
  return { out, sent: io.built.at(-1) as Record<string, unknown> }
}
const size = (p: Record<string, unknown>) => [p.width, p.height]

describe('the model of a picture from the chat (A204)', () => {
  it('no model in the call: the one picked in Create, not the first in the folder', async () => {
    expect((await make({})).sent.model).toBe('picked_sdxl.safetensors')
    expect(useModelPickStore.getState().pending).toBeNull()
  })

  it('a name that fits several files: the one picked in Create is meant', async () => {
    expect((await make({ model: 'sdxl' })).sent.model).toBe('picked_sdxl.safetensors')
  })

  it.each(['default', 'auto', 'last used', 'None'])('"%s" is no file name: the same as leaving it out', async (model) => {
    expect((await make({ model })).sent.model).toBe('picked_sdxl.safetensors')
  })

  it('NEGATIVE CONTROL: a file the user names wins over Create', async () => {
    expect((await make({ model: 'aOldest_sdxl' })).sent.model).toBe('aOldest_sdxl.safetensors')
  })

  it('a clip: the video model picked in Create', async () => {
    useCreateStore.getState().setVideoModel('wan2.2_ti2v_5B_fp16.safetensors')
    await registry.execute('video_generate', { prompt: 'waves' }, 1, run)
    expect(io.built.at(-1)?.model).toBe('wan2.2_ti2v_5B_fp16.safetensors')
  })
})

describe('the size of a picture from the chat (A205)', () => {
  it('THE REPORT: 1440 x 2560 in Create, no size in the call', async () => {
    expect(size((await make({})).sent)).toEqual([1440, 2560])
  })

  it('a size in the call wins, flat and in settings', async () => {
    expect(size((await make({ settings: { width: 768, height: 512 } })).sent)).toEqual([768, 512])
    expect(size((await make({ width: 640, height: 640 })).sent)).toEqual([640, 640])
  })

  it('only a ratio in the call: that ratio at Create\'s pixel count', async () => {
    expect(size((await make({ settings: { aspectRatio: '16:9' } })).sent)).toEqual([2560, 1440])
  })

  it('a whole figure: Create\'s size when the user set one, the portrait frame when not', async () => {
    useCreateStore.getState().setSize(1216, 832)
    expect(size((await make({ prompt: 'full body photo of a man' })).sent)).toEqual([1216, 832])
    useCreateStore.getState().setSize(1024, 1024)
    expect(size((await make({ prompt: 'full body photo of a man' })).sent)).toEqual([832, 1216])
  })

  it('another model of the same family takes the size as it stands', async () => {
    expect(size((await make({ model: 'aOldest_sdxl' })).sent)).toEqual([1440, 2560])
  })

  it('a model of another family: Create\'s shape at the size it was trained on', async () => {
    const [w, h] = size((await make({ model: 'v1-5-pruned' })).sent) as number[]
    expect(w * h).toBeLessThan(512 * 512 * 1.05)
    expect(w / h).toBeCloseTo(1440 / 2560, 1)
  })

  it('a size nobody set says nothing about another model', async () => {
    useCreateStore.getState().setSize(1024, 1024)
    expect(size((await make({ model: 'v1-5-pruned' })).sent)).toEqual([512, 512])
  })

  it('an own workflow gets Create\'s size too', async () => {
    const own = {
      id: 'w', name: 'Mine', source: 'manual', mode: 'api', modelTypes: ['sdxl'], installedAt: 0,
      parameterMap: { width: { nodeId: '4', inputKey: 'width' }, height: { nodeId: '4', inputKey: 'height' } },
      workflow: {
        '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'picked_sdxl.safetensors' } },
        '4': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
      },
    }
    const before = useWorkflowStore.getState().getWorkflowForModel
    useWorkflowStore.setState({ getWorkflowForModel: () => own } as never)
    try { await make({}) } finally { useWorkflowStore.setState({ getWorkflowForModel: before }) }
    const graph = io.graphs.at(-1) as Record<string, { inputs: Record<string, unknown> }>
    expect([graph['4'].inputs.width, graph['4'].inputs.height]).toEqual([1440, 2560])
  })

  it('NEGATIVE CONTROL: a job of the phone and a chat background keep their own size', async () => {
    await generateMediaForRemote('image', { prompt: 'x' }, 'c1')
    expect(size(io.built.at(-1)!)).toEqual([1024, 1024])
  })
})

describe('the other values of Create', () => {
  it('steps, CFG, sampler and scheduler arrive; a call that names steps wins', async () => {
    useCreateStore.setState({ steps: 33, cfgScale: 5.5, sampler: 'euler', scheduler: 'simple' })
    expect((await make({})).sent).toMatchObject({ steps: 33, cfgScale: 5.5, sampler: 'euler', scheduler: 'simple' })
    expect((await make({ steps: 12 })).sent.steps).toBe(12)
  })

  it('with Create on Video or Music, the picture takes the image tab\'s values, not the clip\'s', async () => {
    useCreateStore.setState({ steps: 33 })
    for (const tab of ['video', 'music'] as const) {
      useCreateStore.getState().setIntent(tab)
      const { sent } = await make({})
      expect([tab, sent.steps, sent.sampler, ...size(sent)]).toEqual([tab, 33, 'dpmpp_2m', 1440, 2560])
      useCreateStore.getState().setIntent('image')
    }
  })

  it('a fixed seed in Create does not reach the chat: every picture gets its own', async () => {
    useCreateStore.getState().setSeed(42)
    expect((await make({})).sent.seed).toBe(-1) // drawn at random by the builder (lib/run-seed)
    expect((await make({ settings: { seed: 7 } })).sent.seed).toBe(7)
  })

  it('negative prompt, LoRA and image count of Create stay in Create', async () => {
    useCreateStore.setState({ negativePrompt: 'blurry', selectedLoras: [{ name: 'x.safetensors', strength: 1 }], batchSize: 4 })
    const { sent } = await make({})
    expect(sent.negativePrompt).toBe('')
    expect(sent.lora).toBeUndefined()
    expect(sent.batchSize).toBe(1)
    useCreateStore.setState({ selectedLoras: [] })
  })
})
