/**
 * Discord, 30.12.2026: "everything is blocked" in the Code tab. A message sent
 * into a chat whose run was still getting ready left the field and stood
 * nowhere. See lib/send-lands.ts and lib/run-abandon.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SEND_RETURNED, sendDuringRun, sendLands, sendWithoutModel } from '../send-lands'
import { __resetOptionalEmbeddingForTests, optionalEmbedding, orAfter, orStopped, untilAbandoned } from '../run-abandon'
import { useSteerStore } from '../../stores/steerStore'
import { useChatNoticeStore } from '../../stores/chatNoticeStore'
import { useChatStore } from '../../stores/chatStore'
import { useUIStore } from '../../stores/uiStore'

const never = () => new Promise<never>(() => {})
const notice = () => useChatNoticeStore.getState().notices.find((n) => n.id === 'send-returned')?.text ?? ''

beforeEach(() => {
  vi.useFakeTimers()
  useSteerStore.setState({ queue: {} })
  useChatNoticeStore.getState().clear()
  useChatStore.setState({ conversations: [], activeConversationId: null })
  __resetOptionalEmbeddingForTests()
})
afterEach(() => { vi.useRealTimers() })

describe('a message sent while a run is claimed', () => {
  it('waits in the queue the run reads', () => {
    expect(sendDuringRun('c1', 'and the tests', false)).toBeUndefined()
    expect(useSteerStore.getState().queue.c1.map((m) => m.text)).toEqual(['and the tests'])
  })
  it('goes back into the field, and says so, when it carries an attachment', () => {
    expect(sendDuringRun('c1', 'see this', true)).toBe(SEND_RETURNED)
    expect(useSteerStore.getState().queue.c1).toBeUndefined()
    expect(notice()).toMatch(/still working/)
  })
})

describe('a send that throws', () => {
  it('gives the text back while it stands nowhere', async () => {
    expect(await sendLands('build it', true, () => Promise.reject(new Error('x')))).toBe(SEND_RETURNED)
    expect(notice()).toMatch(/back in the field/)
  })
  it('does not put it into the field a second time when it is in the chat', async () => {
    const id = useChatStore.getState().createConversation('m', '', 'codex')
    const result = await sendLands('build it', true, async () => {
      useChatStore.getState().addMessage(id, { id: 'u', role: 'user', content: 'build it', timestamp: Date.now() })
      throw new Error('x')
    })
    expect(result).toBeUndefined()
    expect(notice()).toMatch(/Send your message again/)
  })
  it('of the app itself has no field, so the caller hears it', async () => {
    await expect(sendLands('pass 2', false, () => Promise.reject(new Error('x')))).rejects.toThrow('x')
  })
})

it('without a model the picker opens and the text stays', () => {
  const ask = vi.spyOn(useUIStore.getState(), 'askForModel')
  expect(sendWithoutModel(true)).toBe(SEND_RETURNED)
  expect(ask).toHaveBeenCalledTimes(1)
  expect(sendWithoutModel(false)).toBeUndefined()
  expect(ask).toHaveBeenCalledTimes(1)
})

describe('a step that never answers', () => {
  it('does not hold a stopped run, and only a stopped one', async () => {
    const abort = new AbortController()
    let done = false
    void untilAbandoned(never(), abort.signal, 1000).then(() => { done = true })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(done).toBe(false)
    abort.abort()
    await vi.advanceTimersByTimeAsync(999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
  })
  it('an error of the run still comes out', async () => {
    await expect(untilAbandoned(Promise.reject(new Error('x')), new AbortController().signal)).rejects.toThrow('x')
  })
  it('ends at its fallback, or at Stop', async () => {
    const late = orAfter<string[]>(never(), [], 100)
    await vi.advanceTimersByTimeAsync(100)
    expect(await late).toEqual([])
    const abort = new AbortController()
    const wait = orStopped(never(), abort.signal)
    abort.abort()
    expect(await wait).toBe('stopped')
  })
  it('of the embedding model is waited for once, not by every later run', async () => {
    const first = optionalEmbedding(never, 100).catch((e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(100)
    expect(await first).toMatch(/in time/)
    const ask = vi.fn(async () => 'vector')
    await expect(optionalEmbedding(ask, 100)).rejects.toThrow()
    expect(ask).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await optionalEmbedding(ask, 100)).toBe('vector')
  })
})
