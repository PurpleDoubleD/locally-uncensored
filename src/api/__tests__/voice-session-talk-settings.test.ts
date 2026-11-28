// W52 (3.1.4): the Voice rows of Settings reach the session. The real
// startVoiceSession runs up to the request that opens the session on the
// voice loop (/session); microphone, voice loop process and brain are stubbed.
//
// Run: npx vitest run src/api/__tests__/voice-session-talk-settings.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const made = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>>, holds: [] as boolean[] }))
vi.mock('../voice-media', () => {
  class VoiceMicError extends Error {}
  class LuVoiceMediaManager {
    selectedMic = {}
    held = false
    updateMic = vi.fn(async () => {})
    constructor(options: Record<string, unknown>) { made.options.push(options) }
    initialize() { return Promise.resolve() }
    disconnect() { return Promise.resolve() }
    enableMic() {}
    holdToTalk(down: boolean) { made.holds.push(down); this.held = down && (made.options.at(-1)?.gate as { talkMode?: string })?.talkMode === 'push-to-talk' }
    get talkHeld() { return this.held }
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
      providerId: 'openai',
      modelLabel: 'Test model',
      toolsSupported: false,
      local: true,
      thinking: () => ({ extra: {}, directExtra: {}, wanted: false, always: false }),
    })),
  }
})

import { holdVoiceTalk, newVoiceChat, startVoiceSession, stopVoiceSession } from '../voice-session'
import { useChatStore } from '../../stores/chatStore'
import { useVoiceStore } from '../../stores/voiceStore'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'
import { useModelStore } from '../../stores/modelStore'

let body: Record<string, unknown> | null = null

beforeEach(() => {
  body = null
  made.options = []
  made.holds = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/session')) {
      body = JSON.parse(String(init?.body))
      // The session stays starting until the test stops it.
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
    }
    return new Response('{}', { status: 404 })
  }))
  useModelStore.setState({ activeModel: 'openai::test-model' } as never)
})
afterEach(() => {
  stopVoiceSession()
  vi.unstubAllGlobals()
  useVoiceStore.getState().resetVoiceDefaults()
})

async function start(): Promise<Record<string, unknown>> {
  void startVoiceSession().catch(() => {})
  await vi.waitFor(() => expect(body).not.toBeNull(), { timeout: 3000 })
  return body!
}

describe('the Voice rows of Settings reach the session (W52)', () => {
  it('by default: hands-free, nothing gated, the voice loop keeps its own turn detection', async () => {
    const sent = await start()
    expect(sent.push_to_talk).toBe(false)
    expect(made.options[0].gate).toEqual({ threshold: 0, quietWhileSpeaking: false, talkMode: 'hands-free' })
    expect(useVoiceSessionStore.getState().pushToTalk).toBe(false)
  })

  it('threshold and echo protection go to the microphone of the session', async () => {
    useVoiceStore.getState().updateVoiceSettings({ loopMicThreshold: 45, loopEchoGuard: true })
    await start()
    expect(made.options[0].gate).toEqual({ threshold: 45, quietWhileSpeaking: true, talkMode: 'hands-free' })
    expect(useVoiceSessionStore.getState().echoGuard).toBe(true)
  })

  it('push to talk: told to the voice loop, never started muted, and the key reaches the microphone', async () => {
    useVoiceStore.getState().updateVoiceSettings({ loopTalkMode: 'push-to-talk', loopStartMuted: true })
    const sent = await start()
    expect(sent.push_to_talk).toBe(true)
    expect(made.options[0].micEnabled).toBe(true)
    expect(useVoiceSessionStore.getState()).toMatchObject({ pushToTalk: true, muted: false, talkHeld: false })
    holdVoiceTalk(true)
    expect(made.holds).toEqual([true])
    expect(useVoiceSessionStore.getState().talkHeld).toBe(true)
    // A second "down" from the key repeating changes nothing.
    holdVoiceTalk(true)
    expect(made.holds).toEqual([true])
    holdVoiceTalk(false)
    expect(useVoiceSessionStore.getState().talkHeld).toBe(false)
  })

  it('start muted still works hands-free', async () => {
    useVoiceStore.getState().updateVoiceSettings({ loopStartMuted: true })
    await start()
    expect(made.options[0].micEnabled).toBe(false)
  })
})

describe('a new chat (3.1.4)', () => {
  it('ends the running session and starts a fresh one in a chat of its own', async () => {
    await start()
    const first = useVoiceSessionStore.getState().conversationId
    expect(first).toBeTruthy()
    expect(useChatStore.getState().conversations.some((c) => c.id === first)).toBe(true)

    body = null
    newVoiceChat()
    expect(useVoiceSessionStore.getState().phase).toBe('starting')
    await vi.waitFor(() => expect(body).not.toBeNull(), { timeout: 3000 })
    const second = useVoiceSessionStore.getState().conversationId
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
  })

  it('without a session only forgets what the last one said', () => {
    useVoiceSessionStore.setState({ phase: 'idle', lines: [{ id: 1, role: 'user', text: 'Hallo', final: true }], endNote: 'ended', conversationId: 'c1' })
    newVoiceChat()
    const state = useVoiceSessionStore.getState()
    expect(state.phase).toBe('idle')
    expect(state.lines).toEqual([])
    expect(state.endNote).toBeNull()
    expect(state.conversationId).toBeNull()
    expect(made.options).toHaveLength(0)
  })
})
