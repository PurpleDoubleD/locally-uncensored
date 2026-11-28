/**
 * 3.1.4: read-aloud in the voice of Voice plays an answer piece by piece and
 * makes the next piece while one plays. Stop ends it at once: the request in
 * flight is aborted, the playback stops, and nothing after it is asked for.
 *
 * Run: npx vitest run src/api/__tests__/pocket-read-aloud-stop.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const plays = vi.hoisted(() => ({ resolvers: [] as Array<() => void>, urls: [] as string[] }))
vi.mock('../voice', () => ({
  playNeuralAudio: vi.fn((url: string) => new Promise<void>((resolve) => { plays.urls.push(url); plays.resolvers.push(resolve) })),
}))
vi.mock('../voice-session', () => ({
  voiceSessionActive: vi.fn(() => false),
  withVoiceEngine: vi.fn(async (work: (loop: object) => Promise<unknown>) =>
    work({ port: 1, token: 't0ken', baseUrl: 'http://127.0.0.1:1', voice: 'charles' })),
}))
vi.mock('../voice-loop', () => ({ getVoiceLoopStatus: vi.fn(), getVoiceLoopRequirements: vi.fn() }))

import { PocketSpeechMiss, readWithPocket } from '../pocket-speech'

interface Call { body: { voice: string; language: string; text: string }; signal: AbortSignal }
let calls: Call[] = []

beforeEach(() => {
  calls = []
  plays.resolvers = []
  plays.urls = []
  let n = 0
  vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: () => `blob:${n++}`, revokeObjectURL: vi.fn() }))
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    calls.push({ body: JSON.parse(String(init.body)), signal: init.signal as AbortSignal })
    return new Response(new Blob([new Uint8Array([1, 2])]), { status: 200 })
  }))
})
afterEach(() => vi.unstubAllGlobals())

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('read-aloud in the voice of Voice', () => {
  it('reads every piece in the voice of Voice, the next made while one plays', async () => {
    const controller = new AbortController()
    const done = readWithPocket(['One.', 'Two.', 'Three.'], { language: 'english', signal: controller.signal, stopped: () => false })
    await tick()
    // The first piece plays and the second is already asked for.
    expect(plays.urls).toEqual(['blob:0'])
    expect(calls.map((c) => c.body.text)).toEqual(['One.', 'Two.'])
    expect(calls[0].body).toEqual({ voice: 'charles', language: 'english', text: 'One.' })
    plays.resolvers[0](); await tick()
    plays.resolvers[1](); await tick()
    plays.resolvers[2]()
    expect(await done).toBe(3)
    expect(calls.map((c) => c.body.text)).toEqual(['One.', 'Two.', 'Three.'])
  })

  it('Stop ends it at once: nothing after it is asked for or played', async () => {
    const controller = new AbortController()
    let stopped = false
    const done = readWithPocket(['One.', 'Two.', 'Three.', 'Four.'], { language: 'german', signal: controller.signal, stopped: () => stopped })
    await tick()
    expect(calls).toHaveLength(2)
    // Stop: what stopSpeechPlayback does (the generation, the abort, the audio).
    stopped = true
    controller.abort()
    plays.resolvers[0]()
    expect(await done).toBe(1)
    await tick()
    expect(calls).toHaveLength(2)
    expect(plays.urls).toEqual(['blob:0'])
    expect(calls.every((c) => c.signal.aborted)).toBe(true)
  })

  it('a refusal before the first piece says why, for the next voice', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ error: 'The voice charles is not installed for German.', code: 'language_missing' }), { status: 422 })))
    const error = await readWithPocket(['Hallo.'], { language: 'german', signal: new AbortController().signal, stopped: () => false }).catch((e) => e)
    expect(error).toBeInstanceOf(PocketSpeechMiss)
    expect(error.miss).toEqual({ kind: 'language-not-installed', language: 'german' })
  })
})
