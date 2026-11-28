// 3.1.4: the frontend half of the app's one way to make room on the card.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const calls: Array<[string, unknown]> = []
let reply: Record<string, unknown> | Error = {}
let tauri = true
vi.mock('../../api/backend', () => ({
  isTauri: () => tauri,
  backendCall: vi.fn(async (cmd: string, args?: unknown) => {
    calls.push([cmd, args])
    if (reply instanceof Error) throw reply
    return reply
  }),
}))
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: { exclusiveVramMode: 'auto' } }) },
}))
vi.mock('../logger', () => ({ log: { info: vi.fn(), warn: vi.fn() } }))

import {
  makeRoom, readCard, waitForFreedVram, roomSentence, makeRoomForChat, chatModelNeedMib,
  lastChatRoomSentence, __resetChatRoomForTests, type CardReading, type ChatRoomDeps, type RoomReply,
} from '../vram-room'

const GB = 1024 * 1024 * 1024
const card = (freeMib: number | null, totalMib = 16384): CardReading => ({ freeMib, totalMib, usedMib: freeMib == null ? null : totalMib - freeMib, unified: false })
const room = (over: Partial<RoomReply> = {}): RoomReply => ({ offloaded: [], notOurs: [], freeBeforeMib: null, freeAfterMib: null, totalMib: null, heldByOthersMib: null, ...over })

beforeEach(() => {
  calls.length = 0
  reply = {}
  tauri = true
  __resetChatRoomForTests()
})

describe('makeRoom', () => {
  it('is one call with the switches and the holders to keep', async () => {
    reply = { offloaded: ['bundled-engine', 'ollama'], notOurs: [], freeBeforeMib: 2000, freeAfterMib: 11000, totalMib: 16384, heldByOthersMib: 5384 }
    const r = await makeRoom({ comfyui: false, lmstudio: true })
    expect(calls).toEqual([['offload_local_models', { includeComfyui: false, lmstudio: true }]])
    expect(r?.offloaded).toEqual(['bundled-engine', 'ollama'])
    expect(r?.freeAfterMib).toBe(11000)
    calls.length = 0
    await makeRoom({ comfyui: true, lmstudio: true, keep: ['ollama', 'voice'] })
    expect(calls[0][1]).toEqual({ includeComfyui: true, lmstudio: true, keep: ['ollama', 'voice'] })
  })

  it('a failed call is null and never throws: making room does not block a run', async () => {
    reply = new Error('bridge down')
    await expect(makeRoom({ comfyui: true, lmstudio: false })).resolves.toBeNull()
  })

  it('an answer from an older backend without the numbers still reads', async () => {
    reply = { offloaded: ['ollama'] }
    const r = await makeRoom({ comfyui: true, lmstudio: false })
    expect(r).toEqual(room({ offloaded: ['ollama'] }))
  })
})

describe('readCard', () => {
  it('reads free and total, and is null outside the desktop app', async () => {
    reply = { freeMib: 9000, totalMib: 16384, usedMib: 7384, unified: false, source: 'nvidia-smi' }
    expect(await readCard()).toEqual({ freeMib: 9000, totalMib: 16384, usedMib: 7384, unified: false })
    tauri = false
    calls.length = 0
    expect(await readCard()).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('a machine that measures nothing answers nulls, not zeros', async () => {
    reply = { freeMib: null, totalMib: null, usedMib: null, unified: false }
    expect((await readCard())?.freeMib).toBeNull()
  })
})

describe('waitForFreedVram', () => {
  it('reads until the freed memory has landed and keeps the largest reading', async () => {
    const seq = [1000, 3000, 6000, 9000, 9050, 9060].map((m) => card(m))
    const sleep = vi.fn(async () => {})
    const got = await waitForFreedVram({ read: async () => seq.shift() ?? null, sleep })
    expect(got?.freeMib).toBe(9060)
    expect(sleep).toHaveBeenCalledTimes(5)
  })

  it('a holder that never lets go ends the wait after two quiet readings', async () => {
    const sleep = vi.fn(async () => {})
    const got = await waitForFreedVram({ read: async () => card(4000), sleep })
    expect(got?.freeMib).toBe(4000)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('a card that cannot be measured costs no wait', async () => {
    const sleep = vi.fn(async () => {})
    expect(await waitForFreedVram({ read: async () => null, sleep })).toBeNull()
    expect(await waitForFreedVram({ read: async () => card(null), sleep })).toEqual(card(null))
    expect(sleep).not.toHaveBeenCalled()
  })
})

describe('roomSentence', () => {
  it('says what was freed and what other programs hold', () => {
    expect(roomSentence(room({ offloaded: ['ollama', 'comfyui'], freeBeforeMib: 4904, freeAfterMib: 11904, heldByOthersMib: 4096 })))
      .toBe('LU already unloaded Ollama and ComfyUI, which freed 6.8 GB. Other programs hold 4.0 GB of the graphics memory; closing a video, a game or a browser gives it back.')
  })

  // Found on the RTX 5080 (28.11.2026): the agent's "free the vram" keeps the
  // model that is answering, and its 12 GB were blamed on "a video, a game or
  // a browser".
  it('a kept answering model is not called another program', () => {
    expect(roomSentence(room({ heldByOthersMib: 12800 }), false, true))
      .toBe('The chat model that is answering stays loaded. It and other programs hold 13 GB of the graphics memory.')
    expect(roomSentence(room({ offloaded: ['comfyui'], freeBeforeMib: 1000, freeAfterMib: 7000, heldByOthersMib: 9300 }), false, true))
      .toBe('LU already unloaded ComfyUI, which freed 5.9 GB. The chat model that is answering stays loaded. It and other programs hold 9.1 GB of the graphics memory.')
    expect(roomSentence(room({ heldByOthersMib: 30000 }), true, true))
      .toBe('The chat model that is answering stays loaded. It and the other programs on this Mac use 29 GB of its memory.')
    // Nothing kept: the words about other programs stay as they were.
    expect(roomSentence(room({ heldByOthersMib: 4096 }), false, false)).toContain('Other programs hold 4.0 GB')
  })

  it('names three holders with commas and one without', () => {
    expect(roomSentence(room({ offloaded: ['bundled-engine', 'lmstudio', 'comfyui'] }))).toBe('LU already unloaded the LU Engine, LM Studio and ComfyUI.')
    expect(roomSentence(room({ offloaded: ['whisper'] }))).toBe('LU already unloaded dictation.')
  })

  it('an ordinary desktop and nothing freed is no sentence', () => {
    expect(roomSentence(room({ heldByOthersMib: 900 }))).toBeNull()
    expect(roomSentence(null)).toBeNull()
  })

  it('on a Mac it speaks of the Mac memory', () => {
    expect(roomSentence(room({ heldByOthersMib: 20480 }), true))
      .toBe('The other programs on this Mac use 20 GB of its memory; closing some of them gives it back.')
  })
})

describe('makeRoomForChat', () => {
  const deps = (over: Partial<ChatRoomDeps> = {}): ChatRoomDeps & { free: ReturnType<typeof vi.fn> } => ({
    canFree: () => true,
    never: () => false,
    loaded: async () => [],
    sizeOf: async () => 9 * GB,
    read: async () => card(6000),
    free: vi.fn(async () => room({ offloaded: ['bundled-engine', 'comfyui'], freeBeforeMib: 6000, freeAfterMib: 14000, heldByOthersMib: 900 })),
    ...over,
  }) as ChatRoomDeps & { free: ReturnType<typeof vi.fn> }

  it('a model that does not fit beside the others gets room, and its own backend stays', async () => {
    const d = deps()
    expect(await makeRoomForChat('ollama', 'qwen3.8:14b', d)).toBe('freed')
    expect(d.free).toHaveBeenCalledWith(['ollama', 'voice'])
    // It fits now, so there is nothing to tell.
    expect(lastChatRoomSentence('ollama', 'qwen3.8:14b')).toBeNull()
  })

  it('a model that is loaded already frees nothing', async () => {
    const d = deps({ loaded: async () => ['qwen3.8:14b'] })
    expect(await makeRoomForChat('ollama', 'qwen3.8:14b', d)).toBe('loaded')
    expect(d.free).not.toHaveBeenCalled()
    const latest = deps({ loaded: async () => ['llama3:latest'] })
    expect(await makeRoomForChat('ollama', 'llama3', latest)).toBe('loaded')
  })

  it('a model that fits into what is free leaves everything loaded', async () => {
    const d = deps({ read: async () => card(chatModelNeedMib(9 * GB)) })
    expect(await makeRoomForChat('ollama', 'm', d)).toBe('fits')
    expect(d.free).not.toHaveBeenCalled()
  })

  it('nothing known means nothing freed: no size, no reading, an unreadable list', async () => {
    for (const over of [
      { sizeOf: async () => null },
      { read: async () => null },
      { read: async () => card(null) },
      { loaded: async () => { throw new Error('no answer') } },
    ] as Partial<ChatRoomDeps>[]) {
      const d = deps(over)
      expect(await makeRoomForChat('lmstudio', 'qwen-7b', d)).toBe('unknown')
      expect(d.free).not.toHaveBeenCalled()
    }
  })

  it('"never" in the settings and a backend LU cannot free are left alone', async () => {
    const never = deps({ never: () => true })
    expect(await makeRoomForChat('ollama', 'm', never)).toBe('skipped')
    const remote = deps({ canFree: () => false })
    expect(await makeRoomForChat('ollama', 'm', remote)).toBe('skipped')
    expect(never.free).not.toHaveBeenCalled()
    expect(remote.free).not.toHaveBeenCalled()
  })

  it('when it still does not fit, the sentence for the chat says what LU did and what others hold', async () => {
    const d = deps({ free: vi.fn(async () => room({ offloaded: ['comfyui'], freeBeforeMib: 6000, freeAfterMib: 8000, heldByOthersMib: 8384 })) })
    expect(await makeRoomForChat('ollama', 'big:27b', d)).toBe('freed')
    expect(lastChatRoomSentence('ollama', 'big:27b'))
      .toBe('LU already unloaded ComfyUI, which freed 2.0 GB. Other programs hold 8.2 GB of the graphics memory; closing a video, a game or a browser gives it back.')
    // Another model, another backend: not theirs.
    expect(lastChatRoomSentence('ollama', 'other')).toBeNull()
    expect(lastChatRoomSentence('lmstudio', 'big:27b')).toBeNull()
  })

  it('nothing of LU was loaded: said as such, and only other programs are named', async () => {
    const d = deps({ free: vi.fn(async () => room({ freeBeforeMib: 6000, freeAfterMib: 6000, heldByOthersMib: 10384 })) })
    expect(await makeRoomForChat('ollama', 'big:27b', d)).toBe('nothing-to-free')
    expect(lastChatRoomSentence('ollama', 'big:27b')).toBe('Other programs hold 10 GB of the graphics memory; closing a video, a game or a browser gives it back.')
  })

  it('a throw anywhere never reaches the chat', async () => {
    const d = deps({ free: vi.fn(async () => { throw new Error('boom') }) })
    await expect(makeRoomForChat('ollama', 'm', d)).resolves.toBe('unknown')
  })
})
