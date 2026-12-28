import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Found in the real app on 28.12.2026, where the mocked shell of the e2e run
 * could not show it: writes that overtook each other, a shell that outlived
 * its chat or the page, and a start at a size the view does not have.
 */
type Call = [string, Record<string, unknown>]
const calls: Call[] = []
const channels: Array<{ onmessage: (e: object) => void }> = []
let answer: (cmd: string, args: Record<string, unknown>) => Promise<unknown>

vi.mock('../../../api/backend', async (original) => ({
  ...(await original<object>()),
  isTauri: () => true,
  backendCall: (cmd: string, args: Record<string, unknown>) => { calls.push([cmd, args]); return answer(cmd, args) },
}))
vi.mock('@tauri-apps/api/core', async (original) => ({ ...(await original<object>()), Channel: class { constructor() { channels.push(this as never) } onmessage = () => {} } }))

const tick = (ms = 0) => new Promise((done) => setTimeout(done, ms))
const of = (cmd: string) => calls.filter(([c]) => c === cmd).map(([, a]) => a)

async function load() {
  vi.resetModules()
  const terminal = await import('../terminal-session')
  const { useChatStore } = await import('../../../stores/chatStore')
  const chat = useChatStore.getState().createConversation('m', '')
  return { terminal, useChatStore, chat }
}

beforeEach(() => {
  calls.length = 0
  const kept = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) })
  answer = async (cmd) => (cmd === 'pty_open' ? { id: 'shell-1', cwd: '/w' } : undefined)
})
afterEach(() => vi.unstubAllGlobals())

describe('the shells of the Terminal view', () => {
  it('sends keys one write after the other, in the order they were typed', async () => {
    const { terminal, chat } = await load()
    await terminal.startTerminal(chat, {})
    let free = () => {}
    answer = (cmd) => (cmd === 'pty_write' ? new Promise<void>((done) => { free = done }) : Promise.resolve())
    for (const key of 'echo') terminal.writeTerminal(chat, key)
    await tick()
    expect(of('pty_write').map((a) => a.data)).toEqual(['e'])
    free()
    await tick()
    expect(of('pty_write').map((a) => a.data)).toEqual(['e', 'cho'])
    free()
    await tick()
    terminal.writeTerminal(chat, '\r')
    await tick()
    expect(of('pty_write').map((a) => a.data)).toEqual(['e', 'cho', '\r'])
  })

  it('starts the shell at the size the view has', async () => {
    const { terminal, chat } = await load()
    const started = terminal.startTerminal(chat, { workingDirectory: '/w' })
    terminal.resizeTerminal(chat, { cols: 43, rows: 34 })
    await started
    expect(of('pty_open')[0]).toMatchObject({ workingDirectory: '/w', cols: 43, rows: 34 })
  })

  it('ends the shell of a deleted chat, and leaves the others', async () => {
    const { terminal, useChatStore, chat } = await load()
    const other = useChatStore.getState().createConversation('m', '')
    await terminal.startTerminal(chat, {})
    answer = async () => ({ id: 'shell-2', cwd: '/w' })
    await terminal.startTerminal(other, {})
    useChatStore.getState().deleteConversation(chat)
    expect(of('pty_close')).toEqual([{ id: 'shell-1' }])
    expect(Object.keys(terminal.useTerminalStore.getState().sessions)).toEqual([other])
  })

  it('ends a shell whose chat went while it started', async () => {
    const { terminal, useChatStore, chat } = await load()
    const started = terminal.startTerminal(chat, {})
    useChatStore.getState().deleteConversation(chat)
    await started
    expect(of('pty_close')).toEqual([{ id: 'shell-1' }])
  })

  it('ends what the page before a reload left running', async () => {
    const { terminal, chat } = await load()
    await terminal.startTerminal(chat, {})
    expect(of('pty_close')).toEqual([])
    await load()
    expect(of('pty_close')).toEqual([{ id: 'shell-1' }])
  })

  it('knows what a live view has drawn, so an old question of a program is not answered again', async () => {
    const { terminal, chat } = await load()
    await terminal.startTerminal(chat, {})
    const say = (text: string) => channels.at(-1)!.onmessage({ kind: 'data', text })
    say('before ')
    expect(terminal.takeTerminalOutput(chat, true)).toEqual({ seen: '', fresh: 'before ' })
    const stop = terminal.listenTerminal(chat, () => {}, true)
    say('seen ')
    stop()
    say('while lowered')
    // A view that answers nothing yet does not count.
    expect(terminal.takeTerminalOutput(chat, false).fresh).toBe('while lowered')
    expect(terminal.takeTerminalOutput(chat, true)).toEqual({ seen: 'before seen ', fresh: 'while lowered' })
    expect(terminal.takeTerminalOutput(chat, true)).toEqual({ seen: 'before seen while lowered', fresh: '' })
  })

  it('what the shell printed may have changed the folder, and a stream of it is one look in two seconds', async () => {
    const { terminal, chat } = await load()
    const { useCodexStore } = await import('../../../stores/codexStore')
    const looks = () => useCodexStore.getState().fileTreeVersion
    await terminal.startTerminal(chat, {})
    vi.useFakeTimers({ now: Date.now() })
    try {
      const say = () => channels.at(-1)!.onmessage({ kind: 'data', text: '% ' })
      const before = looks()
      say()
      vi.advanceTimersByTime(500)
      expect(looks()).toBe(before + 1)
      for (let i = 0; i < 40; i++) { say(); vi.advanceTimersByTime(100) }
      expect(looks()).toBeLessThanOrEqual(before + 3)
    } finally { vi.useRealTimers() }
  })
})
