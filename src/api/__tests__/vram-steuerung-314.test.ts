/**
 * 3.1.4: LU steers the graphics memory itself. The pieces that are not the
 * room call (lib/__tests__/vram-room.test.ts): the agent's render counts what
 * other programs hold, the agent can see and free the memory through
 * lu_service, and the two local chat providers ask for room before a load.
 *
 * Run: npx vitest run src/api/__tests__/vram-steuerung-314.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const backend = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  replies: {} as Record<string, unknown>,
}))
vi.mock('../backend', async (orig) => ({
  ...(await orig<typeof import('../backend')>()),
  isTauri: () => true,
  backendCall: vi.fn(async (cmd: string, args?: unknown) => {
    backend.calls.push([cmd, args])
    const r = backend.replies[cmd]
    if (r instanceof Error) throw r
    return r ?? {}
  }),
}))
const loaded = vi.hoisted(() => ({ ollama: [] as Array<{ name: string; size: number; sizeVram: number; contextLength: number }>, lms: [] as string[], comfy: null as number | null }))
vi.mock('../ollama', async (orig) => ({ ...(await orig<typeof import('../ollama')>()), readLoadedModels: vi.fn(async () => loaded.ollama) }))
vi.mock('../lmstudio', async (orig) => ({ ...(await orig<typeof import('../lmstudio')>()), readLoadedLmStudioModels: vi.fn(async () => loaded.lms) }))
vi.mock('../comfyui', async (orig) => ({ ...(await orig<typeof import('../comfyui')>()), getComfyHeldVramBytes: vi.fn(async () => loaded.comfy) }))

import { decideUnload, heldByOthersGB } from '../vram-handoff'
import { lmStudioModelBytes } from '../chat-room'
import { executeLuService } from '../mcp/self-control-tools'
import { firstWaitActivity } from '../../lib/first-wait-vram'
import { makeRoomForChat, __resetChatRoomForTests } from '../../lib/vram-room'
import { useSettingsConfirmStore } from '../../stores/settingsConfirmStore'
import { useSettingsAuditStore } from '../../stores/settingsAuditStore'
import { useChatStore } from '../../stores/chatStore'
import { useModelStore } from '../../stores/modelStore'
import { asksAboutSelfControl } from '../../lib/settings-tool-names'
import type { AgentRunContext } from '../agent-context'

const GB = 1024 * 1024 * 1024
const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')

describe('the agent render counts what other programs hold (staff report 23.11.2026)', () => {
  const base = { textVramBytes: 6 * GB, modelFootprintGB: 9, systemVramGB: 16, mode: 'auto' as const }

  it('before 3.1.4: 6 GB of chat model and a 9 GB render fit a 16 GB card on paper', () => {
    expect(decideUnload(base).unload).toBe(false)
    expect(decideUnload({ ...base, heldByOthersGB: null }).unload).toBe(false)
  })

  it('with a video and a second screen holding 2.5 GB they do not, and the chat model makes room', () => {
    const d = decideUnload({ ...base, heldByOthersGB: 2.5 })
    expect(d.unload).toBe(true)
    expect(d.reason).toBe('auto: text 6.0GB + model 9GB + other programs 2.5GB = 17.5GB > 16GB VRAM')
  })

  it('an ordinary desktop changes nothing, and "never" stays never', () => {
    expect(decideUnload({ ...base, heldByOthersGB: 0.8 }).unload).toBe(false)
    expect(decideUnload({ ...base, heldByOthersGB: 9, mode: 'never' }).unload).toBe(false)
  })

  it('what others hold is what is in use minus the chat models and ComfyUI', () => {
    // 12 GB in use: 6 GB chat model, 3.5 GB ComfyUI, the rest is not LU's.
    expect(heldByOthersGB(12 * 1024, 6 * GB, 3.5 * GB)).toBeCloseTo(2.5, 5)
    // ComfyUI not running: its share is nothing.
    expect(heldByOthersGB(8 * 1024, 6 * GB, null)).toBeCloseTo(2, 5)
    // An estimate that is too high must not go negative, and no reading is no claim.
    expect(heldByOthersGB(4 * 1024, 6 * GB, null)).toBe(0)
    expect(heldByOthersGB(null, 6 * GB, null)).toBeNull()
  })

  it('the hand-off waits for the memory it freed before ComfyUI loads', () => {
    const src = read('../vram-handoff.ts')
    const wait = src.indexOf('if (evictedModel || evictedLms || evictedBundled) await waitForFreedVram()')
    const generate = src.indexOf("emitHandoff('loading_image_model', { kind, detail: targetModel })")
    expect(wait).toBeGreaterThan(0)
    expect(generate).toBeGreaterThan(wait)
  })
})

describe('the two local chat providers ask for room before a load', () => {
  it('Ollama: after a parked model is back, before the request is built', () => {
    const src = read('../providers/ollama-provider.ts')
    expect(src.split('await makeRoomForOllamaChat(model)').length - 1).toBe(2)
    for (const part of src.split('await chatBackendsBack()').slice(1)) {
      expect(part.trimStart().startsWith('// 3.1.4')).toBe(true)
    }
  })

  it('LM Studio: only a server on this machine that is LM Studio, never the LU Engine', () => {
    const src = read('../providers/openai-provider.ts')
    expect(src.split('else await this.makeRoomForLocalModel(model)').length - 1).toBe(2)
    const body = src.slice(src.indexOf('private async makeRoomForLocalModel('), src.indexOf('private get isLanBackend()'))
    expect(body).toContain('if (!/:1234(\\/|$)/.test(this.baseUrl)) return')
    expect(body).not.toContain('localEffortServer')
    expect(body).toContain("host !== 'localhost'")
  })

  it('an LM Studio id says its size through its parameter count, or nothing', () => {
    expect(lmStudioModelBytes('qwen/qwen3-14b')).toBe(Math.round(14 * 0.75 * 1e9))
    expect(lmStudioModelBytes('google/gemma-3-4b-it')).toBe(3e9)
    expect(lmStudioModelBytes('mistral-small')).toBeNull()
  })

  it('the first-wait line says what LU already did when the model still runs partly on the CPU', async () => {
    __resetChatRoomForTests()
    await makeRoomForChat('ollama', 'big:27b', {
      canFree: () => true, never: () => false, loaded: async () => [], sizeOf: async () => 20 * GB,
      read: async () => ({ freeMib: 6000, totalMib: 16384, usedMib: 10384, unified: false }),
      free: async () => ({ offloaded: ['comfyui'], notOurs: [], freeBeforeMib: 6000, freeAfterMib: 11000, totalMib: 16384, heldByOthersMib: 5384 }),
    })
    const line = firstWaitActivity({
      reading: { label: 'Reading the conversation', kind: 'reading' },
      model: 'big:27b',
      loaded: [{ name: 'big:27b', size: 20 * GB, sizeVram: 10 * GB, contextLength: 8192 }],
      installed: [],
    })
    expect(line?.hint).toContain('Only 10 GB of big:27b')
    expect(line?.hint).toContain('LU already unloaded ComfyUI, which freed 4.9 GB. Other programs hold 5.3 GB of the graphics memory; closing a video, a game or a browser gives it back.')
    // A model LU made no room for reads as before.
    const other = firstWaitActivity({
      reading: { label: 'Reading the conversation', kind: 'reading' },
      model: 'other:27b',
      loaded: [{ name: 'other:27b', size: 20 * GB, sizeVram: 10 * GB, contextLength: 8192 }],
      installed: [],
    })
    expect(other?.hint).not.toContain('LU already unloaded')
  })
})

describe('lu_service vram: the model can see and free the graphics memory', () => {
  const CONV = 'chat-vram'
  const queue = () => useSettingsConfirmStore.getState().queue
  function seed(user: string) {
    useChatStore.setState({ conversations: [{ id: CONV, title: 't', messages: [{ id: 'u1', role: 'user', content: user, timestamp: 2 }] }] } as never)
  }
  const run = (): AgentRunContext => ({
    token: `t-${Math.random()}`, chatId: null, conversationId: CONV, workspace: null, artifactMode: false,
    readOnlyShellTurn: false, mode: null, artifacts: [], settingsCard: true, toolCallId: 'call-1',
  } as AgentRunContext)
  async function answer(allow: boolean) {
    for (let i = 0; i < 200 && queue().length === 0; i++) await Promise.resolve()
    const req = queue()[0]?.req
    expect(req).toBeTruthy()
    useSettingsConfirmStore.getState().answer(req!.id, allow)
    return req!
  }

  beforeEach(() => {
    backend.calls.length = 0
    backend.replies = {
      vram_reading: { freeMib: 3072, totalMib: 16384, usedMib: 13312, unified: false },
      bundled_engine_status: { running: false },
    }
    loaded.ollama = [{ name: 'qwen3.8:14b', size: 9 * GB, sizeVram: 9 * GB, contextLength: 8192 }]
    loaded.lms = []
    loaded.comfy = 3 * GB
    useSettingsConfirmStore.setState({ queue: [] })
    useSettingsAuditStore.setState({ rows: [] })
    useModelStore.setState({ activeModel: 'qwen3.8:14b' } as never)
  })

  it('status reads without a card and names every holder', async () => {
    seed('what is using my vram?')
    const out = await executeLuService({ service: 'vram', action: 'status' }, run())
    expect(out).toBe('3.0 GB of graphics memory free of 16 GB. Loaded: Ollama: qwen3.8:14b (9.0 GB on the card); ComfyUI: 3.0 GB.')
    expect(queue()).toHaveLength(0)
    expect(backend.calls.map((c) => c[0])).not.toContain('offload_local_models')
  })

  it('status on a machine with nothing loaded and nothing measured says so', async () => {
    backend.replies.vram_reading = { freeMib: null, totalMib: null, usedMib: null, unified: false }
    loaded.ollama = []
    loaded.comfy = null
    seed('how much vram is free?')
    expect(await executeLuService({ service: 'vram', action: 'status' }, run()))
      .toBe('This machine does not report how much graphics memory is free. LU has nothing loaded.')
  })

  it('free asks on a card, keeps the model that is answering, and says what it came to', async () => {
    backend.replies.offload_local_models = { offloaded: ['comfyui'], notOurs: [], freeBeforeMib: 3072, freeAfterMib: 6144, totalMib: 16384, heldByOthersMib: 1024 }
    seed('please free up some vram')
    const p = executeLuService({ service: 'vram', action: 'free' }, run())
    const req = await answer(true)
    expect(req.action?.title).toBe('Free graphics memory')
    expect(req.action?.details[1]).toBe('The chat model that is answering stays loaded.')
    const out = await p
    const call = backend.calls.find((c) => c[0] === 'offload_local_models')
    expect(call?.[1]).toEqual({ includeComfyui: true, lmstudio: true, keep: ['ollama', 'voice'] })
    expect(out.split('\n')[0]).toBe('LU already unloaded ComfyUI, which freed 3.0 GB. 6.0 GB are free now of 16 GB.')
    expect(useSettingsAuditStore.getState().rows[0]?.outcome).toBe('applied')
  })

  it('a no on the card frees nothing', async () => {
    seed('free the vram')
    const p = executeLuService({ service: 'vram', action: 'free' }, run())
    await answer(false)
    await p
    expect(backend.calls.map((c) => c[0])).not.toContain('offload_local_models')
  })

  it('a request the user did not make gets no card and frees nothing', async () => {
    seed('write me a poem about autumn')
    const out = await executeLuService({ service: 'vram', action: 'free' }, run())
    expect(out).toMatch(/^Refused: the user did not ask/)
    expect(queue()).toHaveLength(0)
    expect(backend.calls.map((c) => c[0])).not.toContain('offload_local_models')
  })

  it('nothing to unload and a holder on another machine are said as they are', async () => {
    backend.replies.offload_local_models = { offloaded: [], notOurs: [{ backend: 'comfyui', target: 'http://10.0.0.5:8188', why: 'runs on another host' }], freeBeforeMib: 3072, freeAfterMib: 3072, totalMib: 16384, heldByOthersMib: 1024 }
    seed('unload everything to free vram')
    const p = executeLuService({ service: 'vram', action: 'free' }, run())
    await answer(true)
    expect((await p).split('\n')[0]).toBe('Nothing was loaded that LU could unload. 3.0 GB are free now of 16 GB. Not freed: comfyui: runs on another host.')
  })

  it('a message about the graphics memory brings the tool along', () => {
    for (const msg of ['free up some vram', 'Mach bitte den Grafikspeicher frei', 'what is using my graphics memory?', 'unload the models']) {
      expect(asksAboutSelfControl(msg), msg).toBe(true)
    }
    expect(asksAboutSelfControl('write me a poem about autumn')).toBe(false)
  })

  it('start and stop are not actions of vram', async () => {
    expect(await executeLuService({ service: 'vram', action: 'stop' }, run())).toBe('Error: for vram, action is status or free.')
  })
})
