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
    listedLoras: async () => ['ink.safetensors', 'sub/pixel_art.safetensors', 'sketch_a.safetensors', 'sketch_b.safetensors'],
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
import { resultMediaUrl } from '../../../lib/chat-media-refs'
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
  useCreateStore.setState({
    backend: 'local', seed: -1, negativePrompt: '', batchSize: 1, gallery: [], loraLanes: {}, loraStrengths: {},
    selectedVae: 'auto', clipSkip: 0, hiresFixEnabled: false,
  })
  create.setIntent('image')
  create.setImageModel('picked_sdxl.safetensors', 'sdxl')
  create.setSize(1440, 2560)
  useCreateStore.setState({ selectedLoras: [] })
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
    const seeds = [(await make({})).sent.seed, (await make({})).sent.seed]
    expect(seeds).not.toContain(42)
    expect(seeds[0]).not.toBe(seeds[1])
    expect((await make({ settings: { seed: 7 } })).sent.seed).toBe(7)
  })

  it('LoRAs with their strengths and the advanced options, for the picked model only', async () => {
    useCreateStore.setState({
      selectedLoras: [{ name: 'ink.safetensors', strength: 0.6 }, { name: 'gone.safetensors', strength: 1 }],
      selectedVae: 'my.vae.safetensors', clipSkip: 2,
    })
    const { sent, out } = await make({})
    expect(sent).toMatchObject({ lora: ['ink.safetensors'], loraStrength: [0.6], vae: 'my.vae.safetensors', clipSkip: 2 })
    expect(out).toContain('no longer in models/loras: gone')
    expect(resultMediaUrl(out)).toContain('/view?filename=')
    const other = (await make({ model: 'aOldest_sdxl' })).sent
    expect([other.lora, other.vae, other.clipSkip]).toEqual([undefined, undefined, undefined])
  })

  it('a LoRA in the call replaces the ones in Create, at the strength set for it there', async () => {
    useCreateStore.setState({ selectedLoras: [{ name: 'ink.safetensors', strength: 0.6 }], loraStrengths: { 'sub/pixel_art.safetensors': 0.35 } })
    expect((await make({ lora: 'pixel art' })).sent).toMatchObject({ lora: ['sub/pixel_art.safetensors'], loraStrength: [0.35] })
    expect((await make({ lora: 'pixel art', loraStrength: 1.2 })).sent.loraStrength).toEqual([1.2])
  })

  it('LoRAs ticked on the image tab count while Create stands on Video', async () => {
    useCreateStore.setState({ selectedLoras: [{ name: 'ink.safetensors', strength: 0.6 }] })
    useCreateStore.getState().setIntent('video')
    expect((await make({})).sent.lora).toEqual(['ink.safetensors'])
    useCreateStore.getState().setIntent('image')
  })

  it('the prompt check sees no words from Create: negative prompt and a character stay there', async () => {
    useCreateStore.setState({ negativePrompt: 'blurry', selectedLoras: [{ name: 'char_luna_sdxl.safetensors', strength: 1 }], batchSize: 4 })
    const { sent } = await make({})
    expect([sent.negativePrompt, sent.lora, sent.batchSize]).toEqual(['', undefined, 1])
  })

  it('HiRes that does not fit the graph is left out and said, the picture still comes', async () => {
    useCreateStore.setState({ hiresFixEnabled: true })
    expect((await make({})).out).toMatch(/^Image generated: [\s\S]*Note: HiRes from Create was left out/)
  })
})

describe('a clip from the chat', () => {
  const clip = async (args: Record<string, unknown>) => {
    const out = await registry.execute('video_generate', { prompt: 'waves', ...args }, 1, run)
    return { out, sent: io.built.at(-1) as Record<string, unknown> }
  }
  beforeEach(() => {
    useCreateStore.getState().setIntent('video')
    useCreateStore.getState().setVideoModel('wan2.2_ti2v_5B_fp16.safetensors')
    useCreateStore.setState({ steps: 17, cfgScale: 4, width: 640, height: 384, frames: 73, fps: 12, selectedLoras: [{ name: 'ink.safetensors', strength: 0.5 }] })
  })

  it('takes model, size, length, steps and LoRAs from Create', async () => {
    expect((await clip({})).sent).toMatchObject({
      model: 'wan2.2_ti2v_5B_fp16.safetensors', steps: 17, cfgScale: 4, width: 640, height: 384, frames: 73, fps: 12, lora: ['ink.safetensors'], loraStrength: [0.5],
    })
  })

  it('what the call names wins, and another model runs at its own values', async () => {
    expect((await clip({ steps: 9, settings: { width: 832, height: 480 } })).sent).toMatchObject({ steps: 9, width: 832, height: 480 })
    const other = (await clip({ model: 'wan2.1_t2v_1.3B' })).sent
    expect(other.steps).not.toBe(17)
    expect(other.lora).toBeUndefined()
  })
})

describe('on the shelf of Create', () => {
  it('a picture is filed once, with the values it ran at, and stays after a restart', async () => {
    await make({ steps: 12 })
    const [item, ...rest] = useCreateStore.getState().gallery
    expect(rest).toEqual([])
    expect(item).toMatchObject({
      type: 'image', filename: 'LU_00002_.png', comfyType: 'output', prompt: 'a lighthouse', model: 'picked_sdxl.safetensors',
      steps: 12, width: 1440, height: 2560, seed: (io.built.at(-1) as Record<string, unknown>).seed,
    })
    const saved = useCreateStore.persist.getOptions().partialize!(useCreateStore.getState()) as { gallery: unknown[] }
    expect(saved.gallery).toHaveLength(1)
  })

  it('nothing is filed for a failure, a phone job or a chat background', async () => {
    io.history = () => ({ status: { completed: true }, outputs: {} })
    await make({})
    io.history = () => finished('LU_00003_.png')
    await generateMediaForRemote('image', { prompt: 'x' }, 'c1')
    expect(useCreateStore.getState().gallery).toEqual([])
  })
})

describe('every wrong way ends with what to do', () => {
  it.each([
    ['a model that is not there', { model: 'midjourney' }, /No installed image model matches "midjourney"\. Installed: aOldest_sdxl/],
    ['a LoRA that is not there', { lora: 'vangogh' }, /LoRA "vangogh" is not installed.*Installed LoRAs: ink/],
    ['a LoRA name that fits several', { lora: 'sketch' }, /fits several files: sketch_a\.safetensors, sketch_b\.safetensors\. Call again with the full file name/],
    ['a size no model makes', { width: 9000, height: 9000 }, /must be a number from 64 to 4096/],
  ])('%s', async (_, args, line) => {
    const { out } = await make(args)
    expect(out).toMatch(line)
    expect(io.submitted).toBe(0)
    // The chat goes on: the next call renders.
    expect((await make({})).out).toMatch(/^Image generated/)
  })

  it('settings this tool does not have are named, not dropped in silence', async () => {
    expect((await make({ settings: { quality: 'high' } })).out).toMatch(/Note: Not used, this tool has no such setting: quality\./)
  })

  it('Stop during a render, then another picture; two calls at once run one after the other', async () => {
    io.history = () => null
    const stop = new AbortController()
    const first = registry.execute('image_generate', { prompt: 'x' }, 1, run, stop.signal)
    await vi.waitFor(() => expect(io.submitted).toBe(1))
    stop.abort()
    expect(await first).toBe('Image generation cancelled.')
    io.history = () => finished('LU_00004_.png')
    const both = await Promise.all([make({ prompt: 'one' }), make({ prompt: 'two' })])
    expect(both.map((b) => b.out.split('\n')[0])).toEqual([expect.stringContaining('"one"'), expect.stringContaining('"two"')])
  })
})
