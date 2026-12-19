// GitHub #237: camera and screen in a voice session. Only a click opens
// them, they close with the session whatever ends it, and the stills go to
// the session's own voice loop and nowhere else. No real camera: every
// stream here is a fake with tracks that record their stop.
//
// Run: node_modules/.bin/vitest run src/api/__tests__/voice-sight.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const net = vi.hoisted(() => ({
  clients: [] as Array<{ sent: Array<[string, unknown]>; handlers: Map<string, Array<(...a: unknown[]) => void>>; connected: boolean }>,
}))

vi.mock('@pipecat-ai/client-js', async (orig) => {
  const real = await orig<typeof import('@pipecat-ai/client-js')>()
  class PipecatClient {
    sent: Array<[string, unknown]> = []
    handlers = new Map<string, Array<(...a: unknown[]) => void>>()
    connected = false
    constructor() { net.clients.push(this) }
    setLogLevel() {}
    on(event: string, handler: (...a: unknown[]) => void) { this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]) }
    off() {}
    async connect() { this.connected = true }
    async disconnect() { this.connected = false }
    sendClientMessage(kind: string, data: unknown) { this.sent.push([kind, data]) }
  }
  return { ...real, PipecatClient }
})
vi.mock('@pipecat-ai/websocket-transport', () => ({ WebSocketTransport: class {} }))
vi.mock('../voice-media', () => {
  class VoiceMicError extends Error {}
  class LuVoiceMediaManager {
    selectedMic = {}
    isMicEnabled = true
    updateMic = vi.fn(async () => {})
    initialize() { return Promise.resolve() }
    disconnect() { return Promise.resolve() }
    sendHeld() {}
    interrupt() {}
    playStartSound() {}
    levels() { return { mic: 0, bot: 0 } }
  }
  return { LuVoiceMediaManager, VoiceMicError }
})
vi.mock('../microphone', () => ({ listMicrophones: vi.fn(async () => []), onMicrophoneChosen: () => () => {} }))
vi.mock('../voice-loop', () => ({
  getVoiceLoopStatus: vi.fn(async () => ({ ready: true })),
  startVoiceLoop: vi.fn(async () => ({ port: 1, token: 't', baseUrl: 'http://127.0.0.1:1', voice: 'v' })),
  stopVoiceLoop: vi.fn(async () => {}),
}))
vi.mock('../voice-speech', () => ({ voiceSessionSpeech: vi.fn(async () => ({})) }))
vi.mock('../workspace-slug', () => ({ resolveChatWorkspaceSlug: vi.fn(async () => 'voice-test') }))
vi.mock('../voice-brain', async (orig) => {
  const real = await orig<typeof import('../voice-brain')>()
  return {
    ...real,
    resolveVoiceBrain: vi.fn(async () => ({
      llm: { base_url: 'http://127.0.0.1:2/v1', model: 'test-model' },
      providerId: 'ollama',
      modelLabel: 'Test model',
      toolsSupported: false,
      local: false,
      thinking: () => ({ extra: {}, directExtra: {}, wanted: false, always: false }),
    })),
  }
})

import { RTVIEvent } from '@pipecat-ai/client-js'
import {
  grabStill, modelSeesImages, setSightMedia, sightErrorText, sightMessage, sightUnavailable, startSight, stillSize, stopSight,
  useVoiceSightStore,
} from '../voice-sight'
import { startVoiceSession, stopVoiceSession } from '../voice-session'
import { useModelStore } from '../../stores/modelStore'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'

/** A stream whose tracks say whether they were stopped, and can end on their own. */
function fakeStream() {
  const listeners: Array<() => void> = []
  const track = {
    kind: 'video',
    stopped: false,
    stop() { this.stopped = true },
    addEventListener: (type: string, fn: () => void) => { if (type === 'ended') listeners.push(fn) },
  }
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream
  return { stream, track, end: () => listeners.forEach((fn) => fn()) }
}

let opened: ReturnType<typeof fakeStream>[] = []
const getUserMedia = vi.fn(async (_c: MediaStreamConstraints) => { const s = fakeStream(); opened.push(s); return s.stream })
const getDisplayMedia = vi.fn(async () => { const s = fakeStream(); opened.push(s); return s.stream })

beforeEach(() => {
  opened = []
  getUserMedia.mockClear()
  getDisplayMedia.mockClear()
  net.clients.length = 0
  setSightMedia({ getUserMedia, getDisplayMedia })
})
afterEach(() => {
  stopVoiceSession()
  stopSight()
  setSightMedia(null)
  vi.unstubAllGlobals()
})

describe('a source opens only when asked and closes for good', () => {
  it('nothing is open before a click', () => {
    expect(useVoiceSightStore.getState().kind).toBeNull()
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(getDisplayMedia).not.toHaveBeenCalled()
  })

  it('the camera asks for video only, never the microphone', async () => {
    expect(await startSight('camera')).toBe(true)
    expect(getUserMedia.mock.calls[0][0]).toMatchObject({ audio: false })
    expect(useVoiceSightStore.getState().kind).toBe('camera')
    stopSight()
    expect(opened[0].track.stopped).toBe(true)
    expect(useVoiceSightStore.getState()).toMatchObject({ kind: null, stream: null })
  })

  it('switching to the screen closes the camera first', async () => {
    await startSight('camera')
    await startSight('screen')
    expect(opened[0].track.stopped).toBe(true)
    expect(useVoiceSightStore.getState().kind).toBe('screen')
  })

  it('the system ending the share switches the source off', async () => {
    await startSight('screen')
    opened[0].end()
    expect(useVoiceSightStore.getState().kind).toBeNull()
    expect(opened[0].track.stopped).toBe(true)
  })

  it('a source that opens after it was switched off again is closed at once', async () => {
    let release: (s: MediaStream) => void = () => {}
    const late = fakeStream()
    setSightMedia({ getUserMedia: () => new Promise<MediaStream>((resolve) => { release = resolve }), getDisplayMedia })
    const opening = startSight('camera')
    expect(useVoiceSightStore.getState().opening).toBe('camera')
    stopSight()
    release(late.stream)
    expect(await opening).toBe(false)
    expect(late.track.stopped).toBe(true)
    expect(useVoiceSightStore.getState().kind).toBeNull()
  })

  it('a refusal says what to do and leaves nothing open', async () => {
    setSightMedia({ getUserMedia: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }) }, getDisplayMedia })
    expect(await startSight('camera')).toBe(false)
    expect(useVoiceSightStore.getState()).toMatchObject({ kind: null, opening: null })
    expect(useVoiceSightStore.getState().error).toMatch(/privacy settings/)
  })
})

describe('when the buttons cannot be used', () => {
  it('a model that cannot see pictures, or a system without the capture', () => {
    expect(sightUnavailable('camera', false, { getUserMedia, getDisplayMedia })).toMatch(/cannot see pictures/)
    expect(sightUnavailable('screen', true, { getUserMedia })).toMatch(/share the screen/)
    expect(sightUnavailable('camera', true, { getDisplayMedia })).toMatch(/camera/)
    expect(sightUnavailable('camera', true, { getUserMedia, getDisplayMedia })).toBeNull()
  })

  it('the model question is the one the chat asks', () => {
    expect(modelSeesImages('ollama::gemma3:4b', undefined)).toBe(true)
    expect(modelSeesImages('ollama::qwen3:8b', undefined)).toBe(false)
    // What the app knows of the model wins over its name, both ways.
    expect(modelSeesImages('ollama::qwen3:8b', { supportsVision: true })).toBe(true)
    expect(modelSeesImages('ollama::llava:7b', { supportsVision: false })).toBe(false)
  })

  it('a closed screen picker is not an error', () => {
    expect(sightErrorText('screen', Object.assign(new Error('Permission denied by user'), { name: 'NotAllowedError' }))).toBeNull()
    expect(sightErrorText('camera', Object.assign(new Error('x'), { name: 'NotReadableError' }))).toMatch(/another app/)
  })
})

describe('the still', () => {
  it('is at most 1280 pixels on its long edge, never larger than the source', () => {
    expect(stillSize(2560, 1440)).toEqual({ width: 1280, height: 720 })
    expect(stillSize(1080, 1920)).toEqual({ width: 720, height: 1280 })
    expect(stillSize(640, 480)).toEqual({ width: 640, height: 480 })
  })

  it('is never sent for a model that cannot see, and there is none while nothing is on', async () => {
    expect(sightMessage(true, () => 'data:image/jpeg;base64,AAAA')).toEqual({ kind: null, image: null })
    await startSight('camera')
    expect(sightMessage(false, () => 'data:image/jpeg;base64,AAAA')).toEqual({ kind: null, image: null })
    expect(sightMessage(true, () => 'data:image/jpeg;base64,AAAA')).toEqual({ kind: 'camera', image: 'data:image/jpeg;base64,AAAA' })
    // A video element without a picture yet gives nothing to send.
    expect(grabStill()).toBeNull()
  })
})

describe('in a session', () => {
  async function live(model: string) {
    useModelStore.setState({ activeModel: model, models: [] } as never)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).endsWith('/session')
      ? new Response(JSON.stringify({ wsUrl: 'ws://127.0.0.1:1/ws', token: 'ticket' }), { status: 200 })
      : new Response('{}', { status: 404 })))
    void startVoiceSession()
    await vi.waitFor(() => expect(useVoiceSessionStore.getState().phase).toBe('live'), { timeout: 3000 })
    return net.clients[0]
  }
  const sights = (client: { sent: Array<[string, unknown]> }) => client.sent.filter(([kind]) => kind === 'sight').map(([, data]) => data)
  const emit = (client: { handlers: Map<string, Array<(...a: unknown[]) => void>> }, event: string) => client.handlers.get(event)?.forEach((fn) => fn())

  it('each turn sends the newest still to the voice loop of the session, and nothing anywhere else', async () => {
    const client = await live('ollama::gemma3:4b')
    const fetchCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length
    await startSight('camera')
    emit(client, RTVIEvent.UserStartedSpeaking)
    emit(client, RTVIEvent.UserStoppedSpeaking)
    // Switched on, then one at the start and one at the end of the turn.
    expect(sights(client).length).toBe(4)
    expect(sights(client).slice(1).every((data) => (data as { kind: string }).kind === 'camera')).toBe(true)
    // No request of its own: the still travels inside the session's socket only.
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchCalls)
    stopSight()
    expect(sights(client).at(-1)).toEqual({ kind: null, image: null })
  })

  it('a model that cannot see never gets a still, even with the camera on', async () => {
    const client = await live('ollama::qwen3:8b')
    await startSight('camera')
    emit(client, RTVIEvent.UserStoppedSpeaking)
    expect(sights(client).every((data) => (data as { image: unknown }).image === null)).toBe(true)
  })

  it('Stop closes the camera with the session', async () => {
    await live('ollama::gemma3:4b')
    await startSight('camera')
    stopVoiceSession()
    expect(opened[0].track.stopped).toBe(true)
    expect(useVoiceSightStore.getState().kind).toBeNull()
  })
})
