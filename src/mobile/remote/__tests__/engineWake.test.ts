/**
 * GH #270: the computer is there, its chat engine is not. The phone stays
 * connected, says what the computer does, and sends the message by itself once
 * the engine answers. When the start fails, the reason of the computer is shown.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { StateStorage } from 'zustand/middleware'
import { createRemoteClientStore, type RemoteClientStoreDeps } from '../remoteClientStore'
import { until } from './chatsRig'
import { startFakeDesktop, type FakeDesktop, type FakeDesktopOptions } from './fakeDesktop'

let desktop: FakeDesktop
afterEach(() => desktop.stop())

function memory(): StateStorage {
  const data = new Map<string, string>()
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) }
}
async function phone(asleep: FakeDesktop['engine'], options: FakeDesktopOptions = {}, deps: RemoteClientStoreDeps = {}) {
  desktop = await startFakeDesktop(options)
  desktop.engine = asleep
  const store = createRemoteClientStore({ autoResume: false, persistWaitMs: 60_000, storage: memory(), enginePollMs: 5, ...deps })
  await store.ready
  await store.useStore.getState().connect(desktop.url, '123456')
  return () => store.useStore.getState()
}
const last = (s: Awaited<ReturnType<typeof phone>>) => s().chats[0].messages.at(-1)!

describe('a chat engine that sleeps', () => {
  it('connecting: connected, not "not reachable", and the models come when the engine is there', async () => {
    const s = await phone({ phase: 'loading' })
    expect(s()).toMatchObject({ status: 'connected', error: null, engine: { phase: 'loading' }, models: [] })
    desktop.engine = null
    await until(() => s().engine === null)
    expect(s().models).toEqual(['qwen3:8b', 'gemma4:e4b'])
  })

  it('a message waits, shows each step, and goes out once and by itself', async () => {
    const s = await phone(null)
    desktop.engine = { phase: 'starting' }
    const sent = s().sendMessage('hello')
    await until(() => s().engine !== null)
    expect(s().engine).toEqual({ phase: 'starting' })
    expect(last(s).state).toBe('pending')
    desktop.engine = { phase: 'rendering' }
    await until(() => JSON.stringify(s().engine) === '{"phase":"rendering"}')
    desktop.engine = null
    expect(await sent).toBe('sent')
    expect(last(s)).toMatchObject({ role: 'assistant', state: 'done' })
    expect(s().chats[0].messages).toHaveLength(2)
    expect(desktop.chatRequests).toHaveLength(1)
    expect(s()).toMatchObject({ status: 'connected', engine: null })
  })

  it('the first message with no model known yet takes the one that loads', async () => {
    const s = await phone({ phase: 'loading' }, { dispatchedModel: '' })
    const sent = s().sendMessage('hello')
    await until(() => desktop.wakes > 0)
    desktop.engine = null
    expect(await sent).toBe('sent')
    expect(last(s).state).toBe('done')
    expect(desktop.chatRequests[0].body.model).toBe('qwen3:8b')
  })

  it('agent mode waits the same way', async () => {
    const s = await phone(null)
    s().setAgentMode(s().newChat(), true)
    desktop.engine = { phase: 'loading' }
    const sent = s().sendMessage('hello')
    await until(() => desktop.wakes > 0)
    desktop.engine = null
    expect(await sent).toBe('sent')
    expect(last(s).state).toBe('done')
  })

  it('a start that fails is said with its reason; the phone stays connected, and "Try again" starts over', async () => {
    const s = await phone(null)
    desktop.engine = { phase: 'loading' }
    const sent = s().sendMessage('hello')
    await until(() => desktop.wakes > 0)
    desktop.engine = { failed: 'failed to load qwen3.gguf: out of memory' }
    await sent
    expect(last(s)).toMatchObject({ state: 'failed', error: { code: 'engine-failed', message: 'failed to load qwen3.gguf: out of memory' } })
    expect(s()).toMatchObject({ status: 'connected', streamingChatId: null, engine: { failed: 'failed to load qwen3.gguf: out of memory' } })
    await s().wakeEngine()
    expect(s().engine).toEqual({ phase: 'starting' })
    desktop.engine = null
    await until(() => s().engine === null)
    expect(await s().retryLast()).toBe('sent')
    expect(last(s).state).toBe('done')
  })

  it('Stop while it waits sends nothing', async () => {
    const s = await phone(null)
    desktop.engine = { phase: 'loading' }
    const sent = s().sendMessage('hello')
    await until(() => desktop.wakes > 0)
    s().stopStreaming()
    await sent
    desktop.engine = null
    await new Promise((r) => setTimeout(r, 40))
    expect(last(s).state).toBe('stopped')
    expect(desktop.chatRequests).toHaveLength(0)
  })

  it('LU leaves the screen while the message waits: it goes out on return', async () => {
    const s = await phone(null)
    desktop.engine = { phase: 'loading' }
    const sent = s().sendMessage('hello')
    await until(() => desktop.wakes > 0)
    await s().handleBackground()
    await sent
    expect(last(s).state).toBe('interrupted')
    desktop.engine = null
    await s().handleForeground()
    await until(() => last(s).state === 'done')
    expect(desktop.chatRequests).toHaveLength(1)
    expect(s().chats[0].messages).toHaveLength(2)
  })

  it('a computer that goes away while it loads reads as not reachable', async () => {
    const s = await phone({ phase: 'loading' })
    await desktop.stop()
    await until(() => s().status === 'offline')
    expect(s().engine).toBeNull()
  })
})
