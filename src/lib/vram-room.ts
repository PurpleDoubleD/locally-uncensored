/**
 * Making room on the graphics card, the frontend half (3.1.4).
 *
 * The app's one way to free graphics memory is `offload_local_models` on the
 * Rust side (commands/vram_room.rs, `make_room`): it asks every holder the run
 * does not need to let go, waits until the memory has landed and answers with
 * what it freed and what is free now. This file is how the frontend asks:
 *
 *   - `makeRoom`: the call, typed.
 *   - `readCard`: what the card holds right now (`vram_reading`).
 *   - `waitForFreedVram`: the same wait for a caller that unloaded something
 *     itself (the agent's render unloads one named model, not everything).
 *   - `makeRoomForChat`: before a chat with an Ollama or LM Studio model that
 *     is not loaded yet. Those two load by themselves, and what does not fit
 *     next to ComfyUI's cached checkpoint or an idle LU Engine went to the
 *     processor without a word. LU frees the others first, but only when the
 *     model would not fit beside them.
 *
 * Nothing here ends a program that is not LU's.
 */
import { backendCall, isTauri } from '../api/backend'
import { useSettingsStore } from '../stores/settingsStore'
import { log } from './logger'

const MIB = 1024 * 1024

export type RoomHolder = 'engine' | 'embed' | 'voice' | 'ollama' | 'lmstudio' | 'comfyui'

/** What `offload_local_models` answers. */
export interface RoomReply {
  offloaded: string[]
  notOurs: Array<{ backend?: string; target?: string; why?: string }>
  freeBeforeMib: number | null
  freeAfterMib: number | null
  totalMib: number | null
  heldByOthersMib: number | null
}

/** What `vram_reading` answers. Every number is null when nothing measured it. */
export interface CardReading {
  freeMib: number | null
  totalMib: number | null
  usedMib: number | null
  /** A Mac: the numbers are the machine's memory. */
  unified: boolean
}

type Raw = Record<string, unknown>

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The card right now, or null where nothing can measure it (the web, a phone). */
export async function readCard(): Promise<CardReading | null> {
  try {
    if (!isTauri()) return null
    const r = await backendCall<Raw>('vram_reading')
    return { freeMib: num(r.freeMib), totalMib: num(r.totalMib), usedMib: num(r.usedMib), unified: r.unified === true }
  } catch {
    return null
  }
}

/**
 * Ask every holder that is not named to let go. `comfyui: false` keeps
 * ComfyUI's cached checkpoint (a render is the caller), `keep` names the
 * holders the run needs. Resolves once the freed memory has landed. Null when
 * the call failed; making room is best effort and never blocks a run.
 */
export async function makeRoom(opts: { comfyui: boolean; lmstudio: boolean; keep?: RoomHolder[] }): Promise<RoomReply | null> {
  try {
    const r = await backendCall<Raw>('offload_local_models', {
      includeComfyui: opts.comfyui,
      lmstudio: opts.lmstudio,
      ...(opts.keep?.length ? { keep: opts.keep } : {}),
    })
    return {
      offloaded: Array.isArray(r.offloaded) ? r.offloaded.filter((x): x is string => typeof x === 'string') : [],
      notOurs: Array.isArray(r.notOurs) ? (r.notOurs as RoomReply['notOurs']) : [],
      freeBeforeMib: num(r.freeBeforeMib),
      freeAfterMib: num(r.freeAfterMib),
      totalMib: num(r.totalMib),
      heldByOthersMib: num(r.heldByOthersMib),
    }
  } catch (err) {
    log.warn('vram_room.make_room_failed', { err: String(err instanceof Error ? err.message : err) })
    return null
  }
}

/** Less growth than this between two readings counts as quiet (vram_room.rs). */
const SETTLE_QUIET_MIB = 128
const SETTLE_STEP_MS = 500
const SETTLE_STEPS = 10

/**
 * The card once a release the caller asked for itself has landed: reads until
 * two readings in a row grew by less than 128 MiB, at most ten times, half a
 * second apart. Null when the card cannot be measured, and then nobody waits.
 */
export async function waitForFreedVram(deps: {
  read?: () => Promise<CardReading | null>
  sleep?: (ms: number) => Promise<void>
} = {}): Promise<CardReading | null> {
  const read = deps.read ?? readCard
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let best = await read()
  if (best?.freeMib == null) return best
  let previous = best.freeMib
  let quiet = 0
  for (let i = 0; i < SETTLE_STEPS; i++) {
    await sleep(SETTLE_STEP_MS)
    const next = await read()
    if (next?.freeMib == null) break
    const grew = next.freeMib - previous
    previous = next.freeMib
    if (next.freeMib > (best.freeMib ?? 0)) best = next
    if (grew < SETTLE_QUIET_MIB) {
      if (++quiet >= 2) break
    } else {
      quiet = 0
    }
  }
  return best
}

// ── What a person is told ────────────────────────────────────────────────

const LABEL: Record<string, string> = {
  'bundled-engine': 'the LU Engine',
  'bundled-embed': 'the embedding helper',
  whisper: 'dictation',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  comfyui: 'ComfyUI',
}

/** Up to this much held by other programs is an ordinary desktop (vram_room.rs). */
const ORDINARY_DESKTOP_MIB = 2048

/** Graphics memory for a person: MiB as the GB a card is sold with. */
export function vramGb(mib: number): string {
  const v = mib / 1024
  return v >= 10 ? `${Math.round(v)} GB` : `${v.toFixed(1)} GB`
}

function list(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * The sentence that goes with "it does not fit": what LU already freed and
 * what other programs still hold. Null when there is nothing to say. The same
 * words as the engine's own advice (vram_room.rs, `room_sentence`).
 *
 * `keptAnswering`: the chat model that is answering was kept on purpose (the
 * agent's "free the graphics memory"). What is still in use then is that
 * model and the other programs together, and saying "other programs hold
 * 13 GB, close a browser" would blame the browser for LU's own model (found on
 * the RTX 5080, 28.11.2026).
 */
export function roomSentence(room: RoomReply | null, unified = false, keptAnswering = false): string | null {
  if (!room) return null
  const parts: string[] = []
  const names = room.offloaded.map((k) => LABEL[k]).filter((n): n is string => !!n)
  if (names.length > 0) {
    const gained = room.freeBeforeMib != null && room.freeAfterMib != null ? room.freeAfterMib - room.freeBeforeMib : 0
    parts.push(`LU already unloaded ${list(names)}${gained >= 100 ? `, which freed ${vramGb(gained)}` : ''}.`)
  }
  const others = room.heldByOthersMib ?? 0
  if (others >= ORDINARY_DESKTOP_MIB) {
    if (keptAnswering) {
      parts.push(unified
        ? `The chat model that is answering stays loaded. It and the other programs on this Mac use ${vramGb(others)} of its memory.`
        : `The chat model that is answering stays loaded. It and other programs hold ${vramGb(others)} of the graphics memory.`)
    } else {
      parts.push(unified
        ? `The other programs on this Mac use ${vramGb(others)} of its memory; closing some of them gives it back.`
        : `Other programs hold ${vramGb(others)} of the graphics memory; closing a video, a game or a browser gives it back.`)
    }
  }
  return parts.length > 0 ? parts.join(' ') : null
}

// ── Before a chat with an Ollama or LM Studio model ──────────────────────

/** Room a model needs beyond its file: its context and work buffers, and the
 *  reserve the engine's own plan keeps (vram_plan.rs, RESERVE_MEASURED). */
export function chatModelNeedMib(sizeBytes: number): number {
  return Math.ceil((sizeBytes * 1.1) / MIB) + 768
}

export interface ChatRoomDeps {
  /** False where LU cannot free anything (the web, a phone, a remote backend). */
  canFree: () => boolean
  /** Names of the models the backend has loaded; a throw means "unknown". */
  loaded: () => Promise<string[]>
  /** The model's size in bytes, or null when the backend does not say. */
  sizeOf: (model: string) => Promise<number | null>
  read: () => Promise<CardReading | null>
  free: (keep: RoomHolder[]) => Promise<RoomReply | null>
  never: () => boolean
}

/** What the last chat that had to make room was told, by backend. Read by the
 *  first-wait hint, so "partly on the CPU" can say what LU already did. */
const lastRoom = new Map<string, { model: string; sentence: string | null; unified: boolean }>()

export function lastChatRoomSentence(backend: 'ollama' | 'lmstudio', model: string): string | null {
  const last = lastRoom.get(backend)
  return last && last.model === model ? last.sentence : null
}

export function __resetChatRoomForTests(): void {
  lastRoom.clear()
}

function sameName(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/:latest$/, '')
  return norm(a) === norm(b)
}

/**
 * Before a chat request to Ollama or LM Studio. When the model is not loaded
 * yet and would not fit into the memory that is free right now, the other
 * holders are asked to let go first: ComfyUI's cache, the LU Engine, and the
 * other of the two. Loaded already, fits, or nothing known: nothing happens.
 * Dictation stays (it runs on the processor). Never throws.
 *
 * Returns what it did: 'fits' and 'loaded' and 'unknown' freed nothing.
 */
export async function makeRoomForChat(
  backend: 'ollama' | 'lmstudio',
  model: string,
  deps: ChatRoomDeps,
): Promise<'skipped' | 'loaded' | 'unknown' | 'fits' | 'freed' | 'nothing-to-free'> {
  try {
    if (!deps.canFree() || deps.never()) return 'skipped'
    let loaded: string[]
    try { loaded = await deps.loaded() } catch { return 'unknown' }
    if (loaded.some((n) => sameName(n, model))) return 'loaded'
    const [size, card] = await Promise.all([deps.sizeOf(model), deps.read()])
    if (size == null || size <= 0 || card?.freeMib == null) return 'unknown'
    const need = chatModelNeedMib(size)
    if (card.freeMib >= need) {
      lastRoom.delete(backend)
      return 'fits'
    }
    const room = await deps.free([backend, 'voice'])
    const freed = (room?.offloaded.length ?? 0) > 0
    const after = room?.freeAfterMib ?? card.freeMib
    // Only worth a sentence when it still does not fit.
    lastRoom.set(backend, { model, sentence: after < need ? roomSentence(room, card.unified) : null, unified: card.unified })
    log.info('vram_room.chat', { backend, model, needMib: need, freeBeforeMib: card.freeMib, freeAfterMib: after, freed: room?.offloaded ?? [] })
    return freed ? 'freed' : 'nothing-to-free'
  } catch (err) {
    log.warn('vram_room.chat_failed', { backend, err: String(err instanceof Error ? err.message : err) })
    return 'unknown'
  }
}

/** `exclusiveVramMode: 'never'`: the person opted out of LU moving models. */
export function vramJugglingOff(): boolean {
  try {
    return useSettingsStore.getState().settings.exclusiveVramMode === 'never'
  } catch {
    return false
  }
}
