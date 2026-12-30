/**
 * Writes only what changed in the chats, instead of the whole history.
 *
 * GH #475 (30.12.2026): the chats are ONE value in IndexedDB. Every write
 * while an answer streamed replaced all of it: 18.8 GB in one minute of answer
 * with 18.3 MB of chats, measured in WebKit.
 *
 * ── The format ───────────────────────────────────────────────────────────
 * `chat-conversations` stays what it always was, the complete history as one
 * JSON string. Beside it lie small rows (keys `chat-conversations/...`) with
 * what changed since that value was written: one row per changed message, one
 * per changed conversation, one for the order of the list. Reading puts them
 * together (lib/idbStorage.ts), so every caller of `getItem` still gets the
 * complete history. A new complete value removes the rows in the SAME
 * transaction, so a crash leaves either the old value with its rows or the
 * new one, never a mix.
 *
 * A complete value is written on the first change after a start, when a chat
 * is deleted, before an update, and with each complete backup file
 * (lib/store-backup.ts). In between, only rows.
 *
 * ── The way back to an older version ─────────────────────────────────────
 * An older LU reads the complete value and ignores the rows, so it opens the
 * chats as of the last complete value. It writes a value without the `journal`
 * mark. The next start of this version sees that and takes over from the rows
 * every chat the older version has not touched (`salvage`), so nothing newer
 * is overwritten and nothing only the rows had is dropped.
 */
import type { StorageValue } from 'zustand/middleware'
import { isMobile } from './device-kind'

/** Rows are a matter of the desktop: a phone writes its chats as it always did. */
export function chatRowsPossible(): boolean {
  return typeof indexedDB !== 'undefined' && !isMobile() && typeof IDBKeyRange !== 'undefined'
}

export type JournalRow =
  /** The list: the order of the chats, and every other field of the state. */
  | { k: 'h'; e: string; ids: string[]; rest: Record<string, unknown> }
  /** One chat: its fields. Plain values inline (`s`), objects in rows of their own.
   *  `u` and `l`: updatedAt and message count in the complete value, null when it is not in there. */
  | { k: 'c'; e: string; id: string; keys: string[]; s: Record<string, unknown>; len: number; u: number | null; l: number | null }
  | { k: 'o'; e: string; id: string; f: string; v: unknown }
  | { k: 'm'; e: string; id: string; i: number; v: unknown }

export interface JournalPut { key: string; text: string }

type Conv = Record<string, unknown> & { id: string; messages: unknown[] }
type State = Record<string, unknown> & { conversations: Conv[] }

/** The mark of a complete value: always the last field, so it is found without parsing megabytes. */
const MARK = /,"journal":"([\w-]+)"\}$/
export function journalMarkOf(text: string): string | null {
  return MARK.exec(text.slice(-100))?.[1] ?? null
}

function isConv(value: unknown): value is Conv {
  const c = value as Partial<Conv> | null
  return !!c && typeof c === 'object' && typeof c.id === 'string' && Array.isArray(c.messages)
}

/** The state when rows can describe it: a list of chats, each with an id of its own. */
function journalable(value: StorageValue<unknown> | null): State | null {
  const state = value?.state as State | undefined
  if (!state || !Array.isArray(state.conversations) || !state.conversations.every(isConv)) return null
  return new Set(state.conversations.map((c) => c.id)).size === state.conversations.length ? state : null
}

const storable = (v: unknown) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol'

function restOf(state: State): Record<string, unknown> {
  return Object.fromEntries(Object.entries(state).filter(([k, v]) => k !== 'conversations' && storable(v)))
}

const stampOf = (c: Conv): number => (typeof c.updatedAt === 'number' ? c.updatedAt : 0)

export type BaseStamps = Map<string, { u: number; l: number }>
export function baseStamps(value: StorageValue<unknown>): BaseStamps {
  const state = journalable(value)
  return new Map((state?.conversations ?? []).map((c) => [c.id, { u: stampOf(c), l: c.messages.length }]))
}

/**
 * Pure: the rows that turn `saved` into `next`. Null when rows cannot say it,
 * or should not: a deleted chat has to leave the disk, so that writes a
 * complete value. Compares by identity, the store updates immutably.
 */
export function journalRows(
  prefix: string, epoch: string, base: BaseStamps, saved: StorageValue<unknown>, next: StorageValue<unknown>,
): JournalPut[] | null {
  const a = journalable(saved)
  const b = journalable(next)
  if (!a || !b || saved.version !== next.version) return null
  const before = new Map(a.conversations.map((c) => [c.id, c]))
  const ids = b.conversations.map((c) => c.id)
  const now = new Set(ids)
  if (a.conversations.some((c) => !now.has(c.id))) return null

  const out: JournalPut[] = []
  const put = (key: string, row: JournalRow) => { out.push({ key: `${prefix}/${key}`, text: JSON.stringify(row) }) }
  const rest = restOf(b)
  if (ids.length !== a.conversations.length || ids.some((id, i) => a.conversations[i].id !== id)
    || JSON.stringify(rest) !== JSON.stringify(restOf(a))) {
    put('h', { k: 'h', e: epoch, ids, rest })
  }
  for (const conv of b.conversations) {
    const old = before.get(conv.id)
    if (old === conv) continue
    const keys = Object.keys(conv).filter((k) => storable(conv[k]))
    const plain: Record<string, unknown> = {}
    for (const f of keys) {
      if (f === 'messages') continue
      const v = conv[f]
      if (v === null || typeof v !== 'object') plain[f] = v
      else if (old?.[f] !== v) put(`o/${conv.id}/${f}`, { k: 'o', e: epoch, id: conv.id, f, v })
    }
    conv.messages.forEach((v, i) => {
      if (old && i < old.messages.length && old.messages[i] === v) return
      put(`m/${conv.id}/${i}`, { k: 'm', e: epoch, id: conv.id, i, v: v ?? null })
    })
    const at = base.get(conv.id)
    put(`c/${conv.id}`, { k: 'c', e: epoch, id: conv.id, keys, s: plain, len: conv.messages.length, u: at?.u ?? null, l: at?.l ?? null })
  }
  return out
}

/** Pure: the complete value with its rows applied, as text without the mark. `text` itself when no row counts. */
export function applyJournal(text: string, rowTexts: readonly string[]): string {
  if (rowTexts.length === 0) return text
  let value: StorageValue<unknown>
  try { value = JSON.parse(text) as StorageValue<unknown> } catch { return text }
  const state = value?.state as State | undefined
  if (!state || !Array.isArray(state.conversations)) return text
  const mark = journalMarkOf(text)

  let head: Extract<JournalRow, { k: 'h' }> | null = null
  const chats = new Map<string, Extract<JournalRow, { k: 'c' }>>()
  const fields = new Map<string, Map<string, unknown>>()
  const messages = new Map<string, Map<number, unknown>>()
  for (const rowText of rowTexts) {
    let row: JournalRow
    try { row = JSON.parse(rowText) as JournalRow } catch { continue }
    if (!row || typeof row !== 'object' || (mark !== null && row.e !== mark)) continue
    if (row.k === 'h') head = row
    else if (row.k === 'c') chats.set(row.id, row)
    else if (row.k === 'o') fields.set(row.id, (fields.get(row.id) ?? new Map()).set(row.f, row.v))
    else if (row.k === 'm') messages.set(row.id, (messages.get(row.id) ?? new Map()).set(row.i, row.v))
  }
  if (!head && chats.size === 0) return text

  const base = new Map(state.conversations.filter(isConv).map((c) => [c.id, c]))
  const built = (row: Extract<JournalRow, { k: 'c' }>): Conv => {
    const old = base.get(row.id)
    const conv = {} as Conv
    for (const f of row.keys) {
      if (f === 'messages') {
        const list: unknown[] = []
        const changed = messages.get(row.id)
        for (let i = 0; i < row.len; i++) {
          const m = changed?.has(i) ? changed.get(i) : old?.messages[i]
          if (m) list.push(m)
        }
        conv.messages = list
      } else if (f in row.s) conv[f] = row.s[f]
      else {
        const own = fields.get(row.id)
        conv[f] = own?.has(f) ? own.get(f) : old?.[f]
      }
    }
    return conv
  }

  let list: Conv[]
  let rest: Record<string, unknown> = {}
  if (mark !== null) {
    const ids = head?.ids ?? state.conversations.filter(isConv).map((c) => c.id)
    list = ids.flatMap((id) => {
      const row = chats.get(id)
      const conv = row ? built(row) : base.get(id)
      return conv ? [conv] : []
    })
    rest = head?.rest ?? {}
  } else {
    // An older version wrote the complete value after these rows.
    const untouched = (row: Extract<JournalRow, { k: 'c' }>) => {
      const old = base.get(row.id)
      return old ? row.u === stampOf(old) && row.l === old.messages.length : row.u === null
    }
    const taken = [...chats.values()].filter(untouched)
    if (taken.length === 0) return text
    const byId = new Map(taken.map((row) => [row.id, built(row)]))
    list = [
      ...[...byId.values()].filter((c) => !base.has(c.id)),
      ...state.conversations.map((c) => byId.get(c?.id) ?? c),
    ]
  }
  // The mark is left out on purpose: the value in memory is no longer the one
  // on the disk, so the next write is a complete one.
  return JSON.stringify({ state: { ...state, ...rest, conversations: list }, version: value.version })
}

export interface ChatJournalIo {
  /** False on a phone and where IndexedDB is missing: then every write is a complete one, as before. */
  enabled: () => boolean
  /** Writes the rows, only while the complete value on the disk still carries `epoch`. Rejects otherwise. */
  putRows: (name: string, epoch: string, rows: JournalPut[]) => Promise<void>
  /** Writes the complete value, with all the care of the ordinary path. */
  putFull: (name: string, text: string) => void | Promise<void>
}

/** Keeps track of what is on the disk, and writes the difference. */
export function createChatJournal(io: ChatJournalIo) {
  let epoch: string | null = null
  let saved: StorageValue<unknown> | null = null
  let base: BaseStamps = new Map()
  let full: StorageValue<unknown> | null = null
  let fullSize = 0
  let rowsOut = false
  let wantFull = false

  return {
    loaded(value: StorageValue<unknown>): void {
      const v = value as StorageValue<unknown> & { journal?: unknown }
      epoch = io.enabled() && typeof v.journal === 'string' ? v.journal : null
      delete v.journal
      saved = full = value
      base = baseStamps(value)
      fullSize = 0
      rowsOut = false
    },

    /** Resolves with the characters of the changes, which set the pause after it.
     *  0 for a complete value written for another reason: it happens once. */
    async write(name: string, value: StorageValue<unknown>): Promise<number> {
      let size = 0
      if (epoch && saved && !wantFull) {
        const rows = journalRows(name, epoch, base, saved, value)
        size = rows?.reduce((n, r) => n + r.text.length, 0) ?? 0
        // An import can change more than half of everything. Then the whole is smaller.
        if (rows && !(size > 1_000_000 && size * 2 > fullSize)) {
          try {
            if (rows.length > 0) {
              await io.putRows(name, epoch, rows)
              rowsOut = true
            }
            saved = value
            return size
          } catch { /* the complete write below has the retries, the fallback and the notice */ }
        }
      }
      wantFull = false
      const mark = io.enabled() && journalable(value) ? crypto.randomUUID() : null
      const text = JSON.stringify(mark ? { ...value, journal: mark } : value)
      saved = full = value
      base = baseStamps(value)
      epoch = mark
      fullSize = text.length
      rowsOut = false
      await io.putFull(name, text)
      return size
    },

    /** The next write is a complete one. */
    requestFull(): void { wantFull = true },
    /** Rows lie on the disk that the complete value does not have. */
    hasRows: (): boolean => rowsOut,
    /** The state of the last complete value, the one the backup listener got as text. */
    fullValue: (): StorageValue<unknown> | null => full,
  }
}
