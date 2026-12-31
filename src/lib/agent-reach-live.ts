/**
 * Der laufende Teil von agent-reach.ts: Rust fragen, ob ein Lauf den Ordner
 * verlassen darf, die Pfade beurteilen lassen und die Freigabe "fuer diesen
 * Chat" halten.
 *
 * Wer bestimmt, dass ein Lauf am ganzen Rechner arbeitet:
 *  - Rust (`fs_agent_reach`): laesst den Chat aus dem Ordner, solange die
 *    Sandbox aus ist. Mit LUs Freigabe-Waechter in Stellung "system" fragt es
 *    dafuer einmal pro App-Start in einem Fenster des Systems, das ein Skript
 *    in der Seite nicht klicken kann.
 *  - Hier: ein Zug vom gekoppelten Handy oder ein Waechter (turnCaps) und ein
 *    Telefon selbst bleiben im Ordner, wie vor 3.1.7.
 */
import { backendCall } from '../api/backend'
import { isTauri } from '../api/in-tauri'
import { getActiveChatId, getActiveConversationId, getActiveWorkspace, type AgentRunContext } from '../api/agent-context'
import { isMobile } from './device-kind'
import { secretAccessOf, secretRefusal } from './secret-paths'
import { turnCaps } from './remote-turn-caps'
import { orAfter } from './run-abandon'
import { readShellSandbox, type ShellSandboxStatus } from './agent-core/shell-sandbox'
import type { PermissionLevel } from '../api/mcp/types'
import { assessReach, closedRefusal, reachAsks, reachStage, touchesPaths, type PathFacts, type PathJudge, type ReachAsk, type ReachMode } from './agent-reach'

// ── Sandbox ──

let sandbox: { on: boolean; at: number } | null = null
const SANDBOX_TTL_MS = 10_000

const sandboxWatchers = new Set<(on: boolean) => void>()

/** Die Einstellungsseite meldet einen Wechsel sofort, ohne auf den Ablauf zu warten. */
export function noteSandboxStatus(status: ShellSandboxStatus | null): void {
  sandbox = { on: status?.mode === 'workspace', at: Date.now() }
  // 3.1.8: die Plakette am Ordner und die Einstellung zeigen denselben Stand.
  for (const w of sandboxWatchers) w(sandbox.on)
}

/** Meldet jeden Wechsel, den noteSandboxStatus erfaehrt. Gibt das Abmelden zurueck. */
export function watchSandbox(fn: (on: boolean) => void): () => void {
  sandboxWatchers.add(fn)
  return () => { sandboxWatchers.delete(fn) }
}

export async function sandboxOn(): Promise<boolean> {
  if (sandbox && Date.now() - sandbox.at < SANDBOX_TTL_MS) return sandbox.on
  try {
    // Not answered in time counts like not answered (Rust checks it again).
    const status = await orAfter<ShellSandboxStatus | null>(readShellSandbox(), null)
    if (!status) throw new Error('no answer')
    noteSandboxStatus(status)
  } catch {
    // Unbekannt: so wie zuletzt, sonst aus (die Vorgabe in Rust).
    sandbox = { on: sandbox?.on ?? false, at: Date.now() }
  }
  return sandbox!.on
}

// ── Rust ──

/** Was Rust zuletzt fuer einen Chat gesagt hat. */
const granted = new Map<string, boolean>()

async function rustReach(chatId: string, on: boolean): Promise<boolean> {
  if (granted.get(chatId) === on) return on
  try {
    const ok = await backendCall<boolean>('fs_agent_reach', { chatId, on })
    granted.set(chatId, ok === true)
    return ok === true
  } catch {
    granted.delete(chatId)
    return false
  }
}

/** Nur fuer Tests: den Speicher leeren. */
export function forgetReachForTests(): void {
  granted.clear()
  sandbox = null
  allowedChats.clear()
}

/**
 * Wo dieser Lauf arbeiten darf. Fragt Rust beim ersten Mal und nach jeder
 * Aenderung; danach aus dem Speicher.
 */
export async function reachModeFor(run?: AgentRunContext | null): Promise<ReachMode> {
  if (isMobile() || !isTauri()) return 'folder'
  const chatId = getActiveChatId(run)
  if (!chatId) return 'folder'
  const conv = getActiveConversationId(run) ?? undefined
  const keepIn = turnCaps(conv) !== undefined || (await sandboxOn())
  const ok = await rustReach(chatId, !keepIn)
  return ok && !keepIn ? 'computer' : 'folder'
}

// ── Pfade ──

/** Die Ordner des Chats: der gewaehlte und die dazugenommenen. Leer: die eigene Sandbox des Chats. */
export function rootsOf(run?: AgentRunContext | null): string[] {
  const ws = getActiveWorkspace(run)
  if (!ws || ws.kind !== 'folder' || !ws.path) return []
  return [ws.path, ...(ws.extraPaths ?? [])]
}

interface RustReachInfo { inside?: boolean; secret?: string | null; system?: boolean; exists?: boolean }

/** Rusts Urteil ueber einen Pfad, fuer diesen Lauf. `cwd` fuer relative Pfade eines Befehls. */
export function judgeFor(run?: AgentRunContext | null, cwd?: string): PathJudge {
  const chatId = getActiveChatId(run)
  const roots = rootsOf(run)
  return async (path: string): Promise<PathFacts> => {
    const info = await backendCall<RustReachInfo>('fs_reach_info', {
      path,
      ...(chatId ? { chatId } : {}),
      roots,
      ...(cwd ? { cwd } : {}),
    })
    return { inside: info?.inside === true, secret: info?.secret ?? null, system: info?.system === true, exists: info?.exists === true }
  }
}

// ── "Allow outside for this chat" ──

/** Nur im Speicher: die Freigabe gehoert zur Sitzung der App, nicht fuer immer zum Chat. */
const allowedChats = new Set<string>()

export function allowReachForChat(conversationId: string | null | undefined): void {
  if (conversationId) allowedChats.add(conversationId)
}

export function reachAllowedForChat(conversationId: string | null | undefined): boolean {
  return !!conversationId && allowedChats.has(conversationId)
}

// ── Die Frage vor einem Aufruf ──

/**
 * Die Ablehnung, die ein Aufruf sicher bekommt, weil er einen geheimen Ort
 * nennt (Schluessel, Browser-Profile, Passwortspeicher, LUs eigene Daten).
 * Dann braucht er keine Karte: ein Ja wuerde nichts oeffnen. Nur am ganzen
 * Rechner fragt es dafuer auch Rust; im Ordner lehnt das Werkzeug alles
 * draussen ohnehin ab, dort gilt nur die Liste in lib/secret-paths.ts.
 */
export async function secretRefusalFor(
  toolName: string,
  args: Record<string, unknown> | undefined,
  run: AgentRunContext | null | undefined,
): Promise<string | null> {
  const a = args ?? {}
  const floor = secretAccessOf(toolName, a)
  if (floor) return secretRefusal(floor)
  if (!reachPossible(toolName)) return null
  if ((await reachModeFor(run)) !== 'computer') return null
  const cwd = typeof a.cwd === 'string' && a.cwd.trim() ? a.cwd : undefined
  try {
    const facts = await assessReach(toolName, a, judgeFor(run, cwd))
    return facts.secret ? closedRefusal(facts.secret) : null
  } catch {
    return null
  }
}

const RANK: Record<PermissionLevel, number> = { auto: 0, confirm: 1, blocked: 2 }

/**
 * Kann der Ort bei diesem Aufruf ueberhaupt mitreden? Ohne `await`, damit ein
 * Tor fuer alle anderen Werkzeuge im selben Takt bleibt wie vorher.
 */
export function reachPossible(toolName: string): boolean {
  return touchesPaths(toolName) && isTauri() && !isMobile()
}

/**
 * Braucht dieser Aufruf eine Karte wegen des Ortes? Fuer jedes Tor, das
 * fragt: Agent-Chat, Code-Tab, Unteragent, Workflow.
 *
 * `globalLevel` ist die Stufe aus den Einstellungen ohne die des Chats. Die
 * strengere der beiden zaehlt: ein "fuer diesen Chat erlauben" vom
 * gekoppelten Handy setzt die Kategorie des Chats auf Auto und darf damit
 * nicht den Weg aus dem Ordner aufmachen (3.1.7, Auftrag Punkt 7).
 */
export async function reachCardFor(
  toolName: string,
  args: Record<string, unknown> | undefined,
  run: AgentRunContext | null | undefined,
  d: { agentBypass?: boolean; codexMode: string | null; categoryLevel: PermissionLevel; globalLevel?: PermissionLevel; override?: PermissionLevel },
): Promise<ReachAsk | null> {
  if (!reachPossible(toolName)) return null
  if ((await reachModeFor(run)) !== 'computer') return null
  const level = d.globalLevel && RANK[d.globalLevel] > RANK[d.categoryLevel] ? d.globalLevel : d.categoryLevel
  const stage = reachStage({ ...d, categoryLevel: level })
  if (stage === 'bypass') return null
  const a = args ?? {}
  const cwd = typeof a.cwd === 'string' && a.cwd.trim() ? a.cwd : undefined
  const facts = await assessReach(toolName, a, judgeFor(run, cwd))
  return reachAsks(stage, facts, reachAllowedForChat(getActiveConversationId(run)))
}
