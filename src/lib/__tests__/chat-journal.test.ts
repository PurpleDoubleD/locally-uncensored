/**
 * GH #475: while an answer streams only the changed messages are written, and
 * nothing of a chat may ever be missing afterwards.
 *
 * Runs the real chat store over a small in-memory IndexedDB with transactions
 * that apply whole or not at all. The same on a real engine:
 * e2e/ssd-writes-475.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation, Message } from '../../types/chat'
import { applyJournal, baseStamps, journalMarkOf, journalRows } from '../chat-journal'

const KEY = 'chat-conversations'
const backendCall = vi.hoisted(() => vi.fn())
vi.mock('../../api/backend', async (original) => ({ ...(await original<typeof import('../../api/backend')>()), backendCall, isTauri: () => false }))

// ── A disk ─────────────────────────────────────────────────────────────────
type Op = { put?: [string, string]; del?: (key: string) => boolean }
function fakeDisk(rows = new Map<string, string>()) {
  const disk = { rows, written: 0, writes: [] as { key: string; size: number }[], failNext: 0 }
  const db = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const ops: Op[] = []
      let aborted = false
      let open = 0
      let done = false
      const tx: Record<string, unknown> = { error: null }
      const settle = () => queueMicrotask(() => {
        if (open > 0 || done) return
        done = true
        if (disk.failNext > 0 && ops.length > 0) { disk.failNext--; aborted = true }
        if (aborted) { (tx.onabort as (() => void) | undefined)?.(); return }
        for (const op of ops) {
          if (op.del) for (const k of [...rows.keys()]) if (op.del(k)) rows.delete(k)
          if (op.put) {
            rows.set(op.put[1], op.put[0])
            disk.written += op.put[0].length
            disk.writes.push({ key: op.put[1], size: op.put[0].length })
          }
        }
        (tx.oncomplete as (() => void) | undefined)?.()
      })
      const ask = (result: unknown) => {
        const r: Record<string, unknown> = { result, error: null }
        open++
        queueMicrotask(() => { (r.onsuccess as (() => void) | undefined)?.(); open--; settle() })
        return r
      }
      tx.abort = () => { aborted = true }
      tx.objectStore = () => ({
        get: (k: string) => ask(rows.get(k)),
        getAll: (range: Range) => ask([...rows].filter(([k]) => range.has(k)).map(([, v]) => v)),
        count: (k: string) => ask(rows.has(k) ? 1 : 0),
        put: (v: string, k: string) => { ops.push({ put: [v, k] }); settle() },
        delete: (k: string | Range) => { ops.push({ del: typeof k === 'string' ? (x) => x === k : (x) => k.has(x) }); settle() },
      })
      return tx
    },
  }
  vi.stubGlobal('indexedDB', {
    open: () => {
      const r: Record<string, unknown> = { result: db }
      queueMicrotask(() => (r.onsuccess as () => void)())
      return r
    },
  })
  vi.stubGlobal('IDBKeyRange', { bound: (lo: string, hi: string) => new Range(lo, hi) })
  return disk
}
class Range {
  private lo: string
  private hi: string
  constructor(lo: string, hi: string) { this.lo = lo; this.hi = hi }
  has(k: string) { return k >= this.lo && k < this.hi }
}
function fakeLocalStorage() {
  const mem = new Map<string, string>()
  return {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k), clear: () => mem.clear(), key: () => null, length: 0,
  }
}

const msg = (id: string, content: string, role: 'user' | 'assistant' = 'user'): Message => ({ id, role, content, timestamp: 1 })
const chat = (id: string, messages: Message[], updatedAt = 1): Conversation =>
  ({ id, title: id, messages, model: 'm', systemPrompt: '', mode: 'lu', createdAt: 1, updatedAt }) as Conversation
const stored = (conversations: Conversation[]) => JSON.stringify({ state: { conversations, activeConversationId: null }, version: 0 })

/** The app starts: new modules, the same disk. Whatever was in memory is gone, like after a kill. */
async function start() {
  vi.resetModules()
  const { useChatStore, flushChatPersist } = await import('../../stores/chatStore')
  await vi.waitFor(() => expect(useChatStore.persist.hasHydrated()).toBe(true))
  return { store: useChatStore, flush: flushChatPersist, chats: () => useChatStore.getState().conversations }
}

beforeEach(() => {
  backendCall.mockReset().mockResolvedValue(null)
  vi.stubGlobal('localStorage', fakeLocalStorage())
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

const big = () => Array.from({ length: 200 }, (_, i) => chat(`old-${i}`, Array.from({ length: 20 }, (_, j) => msg(`${i}-${j}`, 'x'.repeat(1000)))))

/** Stream `count` tokens of 25 ms each into a message. */
async function stream(app: Awaited<ReturnType<typeof start>>, id: string, messageId: string, count: number, token = 'word ') {
  let text = ''
  for (let i = 0; i < count; i++) {
    text += token
    app.store.getState().updateMessageContent(id, messageId, text)
    await vi.advanceTimersByTimeAsync(25)
  }
  return text
}

describe('an answer streams into a large history', () => {
  it('writes the changed message, not the history', async () => {
    const disk = fakeDisk(new Map([[KEY, stored(big())]]))
    const app = await start()
    vi.useFakeTimers()
    const id = app.store.getState().createConversation('m', '')
    app.store.getState().addMessage(id, msg('q', 'question'))
    app.store.getState().addMessage(id, msg('a', '', 'assistant'))
    await app.flush()
    disk.written = 0; disk.writes = []
    await stream(app, id, 'a', 2400)
    // One minute. The history is 4 MB, the answer 12 KB.
    expect(disk.writes.some((w) => w.key === KEY)).toBe(false)
    expect(disk.written).toBeLessThan(300_000)
    expect(disk.written).toBeGreaterThan(12_000)
  })

  it('a kill in the middle costs the last two seconds, never the chat', async () => {
    fakeDisk(new Map([[KEY, stored(big())]]))
    const app = await start()
    vi.useFakeTimers()
    const id = app.store.getState().createConversation('m', '')
    app.store.getState().addMessage(id, msg('q', 'question'))
    app.store.getState().addMessage(id, msg('a', '', 'assistant'))
    const text = await stream(app, id, 'a', 1000)
    vi.useRealTimers()

    const after = await start()
    expect(after.chats()).toHaveLength(201)
    const [q, a] = after.chats().find((c) => c.id === id)!.messages
    expect(q.content).toBe('question')
    expect(text.startsWith(a.content)).toBe(true)
    expect(text.length - a.content.length).toBeLessThanOrEqual((2100 / 25) * 5)
    expect(after.chats().find((c) => c.id === 'old-7')!.messages).toHaveLength(20)
  })

  it('two chats at once: both answers come back, each in its chat', async () => {
    fakeDisk(new Map([[KEY, stored(big())]]))
    const app = await start()
    const s = app.store.getState()
    const ids = [s.createConversation('m', ''), s.createConversation('m', '')]
    for (const id of ids) { s.addMessage(id, msg('q', `q ${id}`)); s.addMessage(id, msg('a', '', 'assistant')) }
    vi.useFakeTimers()
    await Promise.all([stream(app, ids[0], 'a', 300, 'one '), stream(app, ids[1], 'a', 300, 'two ')])
    await app.flush()
    vi.useRealTimers()
    const after = await start()
    expect(after.chats().find((c) => c.id === ids[0])!.messages[1].content).toBe('one '.repeat(300))
    expect(after.chats().find((c) => c.id === ids[1])!.messages[1].content).toBe('two '.repeat(300))
  })

  it('an agent answer of several megabytes is written with pauses that grow with its size', async () => {
    const disk = fakeDisk(new Map([[KEY, stored(big())]]))
    const app = await start()
    const id = app.store.getState().createConversation('m', '')
    app.store.getState().addMessage(id, msg('a', '', 'assistant'))
    await app.flush()
    vi.useFakeTimers()
    disk.written = 0
    const blocks: NonNullable<Message['agentBlocks']> = []
    for (let step = 0; step < 60; step++) {
      blocks.push({ id: `b${step}`, phase: 'action', content: 'r'.repeat(50_000), timestamp: step } as never)
      app.store.getState().updateMessageAgentBlocks(id, 'a', [...blocks])
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(disk.written / 60).toBeLessThan(400_000)
    await app.flush()
    vi.useRealTimers()
    expect((await start()).chats().find((c) => c.id === id)!.messages[0].agentBlocks).toHaveLength(60)
  })
})

describe('the complete value and its rows', () => {
  it('a deleted chat leaves the disk at once, with its rows', async () => {
    const disk = fakeDisk(new Map([[KEY, stored([chat('keep', [msg('1', 'a')])])]]))
    const app = await start()
    const id = app.store.getState().createConversation('m', '')
    app.store.getState().addMessage(id, msg('q', 'SECRET'))
    await app.flush()
    app.store.getState().addMessage(id, msg('q2', 'SECRET too'))
    await app.flush()
    app.store.getState().deleteConversation(id)
    await app.flush()
    expect([...disk.rows.values()].join()).not.toContain('SECRET')
    expect((await start()).chats().map((c) => c.id)).toEqual(['keep'])
  })

  it('a failed row write falls back to a complete one', async () => {
    const disk = fakeDisk(new Map([[KEY, stored([chat('a', [msg('1', 'x')])])]]))
    const app = await start()
    app.store.getState().addMessage('a', msg('2', 'y'))
    await app.flush()
    disk.failNext = 1
    app.store.getState().addMessage('a', msg('3', 'z'))
    await app.flush()
    expect(disk.writes.at(-2)!.key).toBe(KEY)
    expect((await start()).chats()[0].messages.map((m) => m.content)).toEqual(['x', 'y', 'z'])
  })

  it('rows never land on a value they do not belong to', async () => {
    const disk = fakeDisk(new Map([[KEY, stored([chat('a', [msg('1', 'x')])])]]))
    const app = await start()
    app.store.getState().addMessage('a', msg('2', 'y'))
    await app.flush()
    // Another window writes its own complete value.
    disk.rows.set(`${KEY}/mark`, 'other')
    app.store.getState().addMessage('a', msg('3', 'z'))
    await app.flush()
    expect((await start()).chats()[0].messages).toHaveLength(3)
  })

  it('an older version reads the complete value, and what it left alone comes back afterwards', async () => {
    const disk = fakeDisk(new Map([[KEY, stored([chat('a', [msg('1', 'x')]), chat('b', [msg('1', 'x')])])]]))
    const app = await start()
    app.store.getState().renameConversation('a', 'A')
    await app.flush()
    app.store.getState().addMessage('a', msg('2', 'only in a row'))
    app.store.getState().addMessage('b', msg('2', 'only in a row'))
    const fresh = app.store.getState().createConversation('m', '')
    app.store.getState().addMessage(fresh, msg('q', 'new chat'))
    await app.flush()

    // The older version: a plain JSON value with every chat, it adds to `b`.
    const old = JSON.parse(disk.rows.get(KEY)!)
    expect(old.state.conversations.map((c: Conversation) => c.id)).toEqual(['a', 'b'])
    old.state.conversations[1].messages.push(msg('9', 'typed in the older version'))
    old.state.conversations[1].updatedAt = 5e12
    disk.rows.set(KEY, JSON.stringify({ state: old.state, version: old.version }))

    const after = await start()
    expect(after.chats().find((c) => c.id === 'a')!.messages.map((m) => m.content)).toEqual(['x', 'only in a row'])
    expect(after.chats().find((c) => c.id === 'b')!.messages.map((m) => m.content)).toEqual(['x', 'typed in the older version'])
    expect(after.chats().find((c) => c.id === fresh)!.messages[0].content).toBe('new chat')
  })

  it('any sequence of changes reads back exactly as it was', () => {
    let seed = 7
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    let n = 0
    for (let round = 0; round < 60; round++) {
      let state = { conversations: [chat('a', [msg('1', 'x')]), chat('b', [])], activeConversationId: null as string | null }
      const base = { state, version: 0 }
      const text = JSON.stringify({ ...base, journal: 'e1' })
      expect(journalMarkOf(text)).toBe('e1')
      const disk = new Map<string, string>()
      let saved = base
      for (let step = 0; step < 25; step++) {
        const at = rnd(state.conversations.length)
        const edit = (c: Conversation): Conversation => {
          const ms = c.messages.slice()
          const i = ms.length ? rnd(ms.length) : 0
          switch (rnd(7)) {
            case 0: ms.push(msg(`n${n++}`, 'new')); break
            case 1: ms.splice(i, 0, msg(`n${n++}`, 'between')); break
            case 2: ms.splice(i, 1); break
            case 3: if (ms[i]) ms[i] = { ...ms[i], content: `edit ${n++}` }; break
            case 4: return { ...c, messages: ms.slice(0, i), forks: { [`k${n++}`]: [ms] } } as unknown as Conversation
            case 5: { const next = { ...c } as Record<string, unknown>; delete next.forks; return next as unknown as Conversation }
            default: return { ...c, title: `t${n++}`, sampling: rnd(2) ? { temperature: rnd(9) } : undefined } as Conversation
          }
          return { ...c, messages: ms, updatedAt: n }
        }
        let conversations = state.conversations.map((c, i) => (i === at ? edit(c) : c))
        if (rnd(6) === 0) conversations = [chat(`c${n++}`, [msg('q', 'q')]), ...conversations]
        if (rnd(8) === 0) conversations = conversations.slice().reverse()
        state = { conversations, activeConversationId: conversations[rnd(conversations.length)].id }
        if (rnd(3) === 0) continue
        const next = { state, version: 0 }
        for (const row of journalRows(KEY, 'e1', baseStamps(base), saved, next)!) disk.set(row.key, row.text)
        saved = next
        expect(JSON.parse(applyJournal(text, [...disk.values()]))).toEqual(JSON.parse(JSON.stringify(next)))
      }
    }
  })
})

describe('the backup file', () => {
  /** What Rust does with the two files (commands/system.rs, with_recent), so the restored chats can be compared. */
  function restored(): { chats: Conversation[]; others: Record<string, string> } {
    const calls = backendCall.mock.calls.filter((c) => /^backup_stores/.test(c[0]))
    const at = calls.map((c) => c[0]).lastIndexOf('backup_stores')
    const complete = JSON.parse(calls[at][1].data)
    const recent = calls.length - 1 > at ? JSON.parse(calls.at(-1)![1].data) : null
    let chats: Conversation[] = JSON.parse(complete[KEY]).state.conversations
    if (recent) {
      expect(recent.__base).toBe(complete.__ts)
      if (recent[KEY]) {
        const all = new Map([...chats, ...JSON.parse(recent[KEY]).state.conversations as Conversation[]].map((c) => [c.id, c]))
        chats = recent.__chatIds.map((id: string) => all.get(id))
      }
    }
    return { chats, others: { ...complete, ...recent } }
  }
  const files = (name: string) => backendCall.mock.calls.filter((c) => c[0] === name)

  it('during an answer only the changes go into the small file, and both together hold everything', async () => {
    fakeDisk(new Map([[KEY, stored(big())]]))
    const app = await start()
    const { backupStoresIfChanged, backupStoresNow } = await import('../store-backup')
    const { useGenerationStore } = await import('../../stores/generationStore')
    vi.useFakeTimers()
    await backupStoresIfChanged()
    expect(files('backup_stores')).toHaveLength(1)

    const id = app.store.getState().createConversation('m', '')
    app.store.getState().addMessage(id, msg('q', 'question'))
    app.store.getState().addMessage(id, msg('a', '', 'assistant'))
    useGenerationStore.getState().setGenerating(id, true)
    for (let s = 0; s < 120; s++) {
      await stream(app, id, 'a', 40)
      if (s % 5 === 4) await backupStoresIfChanged()
    }
    expect(files('backup_stores')).toHaveLength(1)
    expect(files('backup_stores_recent').length).toBeLessThanOrEqual(4)
    expect(files('backup_stores_recent').length).toBeGreaterThanOrEqual(3)
    expect(Math.max(...files('backup_stores_recent').map((c) => c[1].data.length))).toBeLessThan(20_000)

    // The answer ends: the backup has it with the next beat.
    app.store.getState().updateMessageContent(id, 'a', 'the end')
    localStorage.setItem('chat-settings', 'changed')
    useGenerationStore.getState().setGenerating(id, false)
    await app.flush()
    expect(await backupStoresIfChanged()).toBe('written')
    expect(restored().chats).toEqual(JSON.parse(JSON.stringify(app.chats())))
    expect(restored().others['chat-settings']).toBe('changed')

    // Deleted: gone from what a restore brings back.
    app.store.getState().deleteConversation('old-3')
    await app.flush()
    await vi.advanceTimersByTimeAsync(5000)
    await backupStoresIfChanged()
    expect(restored().chats.some((c) => c.id === 'old-3')).toBe(false)

    // Later one complete file takes the small one in, then silence.
    const before = files('backup_stores').length
    expect(files('backup_stores_recent').at(-1)).toBe(backendCall.mock.calls.filter((c) => /^backup_stores/.test(c[0])).at(-1))
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(await backupStoresIfChanged()).toBe('written')
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(await backupStoresIfChanged()).toBe('unchanged')
    expect(files('backup_stores')).toHaveLength(before + 1)
    expect(files('backup_stores').at(-1)).toBe(backendCall.mock.calls.filter((c) => /^backup_stores/.test(c[0])).at(-1))

    // Before an update: complete, with a change nobody has written yet.
    app.store.getState().renameConversation(id, 'renamed')
    expect(await backupStoresNow()).toBe(true)
    expect(backendCall.mock.calls.at(-1)![0]).toBe('backup_stores')
    expect(restored().chats.find((c) => c.id === id)!.title).toBe('renamed')
  })

  it('closing the window mid-answer hands over what is on screen', async () => {
    fakeDisk(new Map([[KEY, stored(big())]]))
    const app = await start()
    const { backupStoresIfChanged, flushSyncStoreBackup } = await import('../store-backup')
    await backupStoresIfChanged()
    await vi.waitFor(() => expect(files('backup_stores')).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 0))
    app.store.getState().addMessage('old-0', msg('late', 'half an ans', 'assistant'))
    expect(flushSyncStoreBackup()).toBe('written')
    expect(restored().chats.find((c) => c.id === 'old-0')!.messages.at(-1)!.content).toBe('half an ans')
  })

  it('a refused small file makes the next one a complete one', async () => {
    fakeDisk(new Map([[KEY, stored(big())]]))
    const app = await start()
    const { backupStoresIfChanged } = await import('../store-backup')
    await backupStoresIfChanged()
    await new Promise((r) => setTimeout(r, 0))
    backendCall.mockRejectedValueOnce('the complete backup is another one')
    app.store.getState().addMessage('old-0', msg('n', 'new'))
    await backupStoresIfChanged()
    await new Promise((r) => setTimeout(r, 0))
    await backupStoresIfChanged()
    expect(backendCall.mock.calls.at(-1)![0]).toBe('backup_stores')
    expect(restored().chats.find((c) => c.id === 'old-0')!.messages).toHaveLength(21)
  })
})
