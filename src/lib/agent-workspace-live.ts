/**
 * Der Arbeitsordner eines laufenden Agent-Chats (3.1.7, A136 Punkt 8).
 *
 * David, 11.12.2026, Windows 3.1.6: im selben Chat den Ordner wechseln oder ein
 * Repo hinzufuegen, und nichts aendert sich. Zwei Ursachen:
 *
 * 1. Der Lauf nahm den Ordner einmal beim Start (`beginAgentRun`) und hielt ihn
 *    bis zum Ende fest. Ein Wechsel waehrend des Laufs galt erst fuer die naechste
 *    Nachricht, und das Modell erfuhr davon nichts.
 * 2. Ein hinzugefuegtes Repo stand nur im Systemhinweis. Jedes Werkzeug gab der
 *    Rust-Seite als Wurzel allein den Hauptordner mit, also lehnte sie jeden
 *    absoluten Pfad in das Extra-Repo mit "escapes the allowed workspace" ab.
 *
 * Hier liegt, was beide Stellen brauchen: welcher gewaehlte Ordner einen Pfad
 * enthaelt, ein Schluessel, an dem ein Wechsel erkannt wird, und der eine Satz,
 * mit dem das Modell vom Wechsel erfaehrt. Der Satz geht als Nutzer-Material ans
 * Ende des Verlaufs, wie eine Steer-Nachricht: der Anfang des Prompts bleibt
 * gleich, der Cache haelt (Punkt 2).
 */
import type { AgentWorkspace } from '../types/agent-workspace'
import { compareKey, lexicalNormalize, pathKey } from './dev-fs-jail'

/** Absolut im Sinne beider Betriebssysteme: `/x`, `\x`, `C:\x`, `C:/x`, `\\server\x`. */
function isAbsoluteLike(p: string): boolean {
  return /^([a-z]:[\\/]|[\\/])/i.test(p.trim())
}

function within(root: string, cand: string): boolean {
  const r = compareKey(lexicalNormalize(root))
  const c = compareKey(lexicalNormalize(cand))
  return c === r || c.startsWith(`${r}/`)
}

/**
 * Die Wurzel, gegen die ein Werkzeugpfad laufen soll: das Extra-Repo, wenn der
 * Pfad absolut in einem davon liegt, sonst der Hauptordner. Relative Pfade
 * bleiben am Hauptordner. Nur Ordner, die der Nutzer im Dialog gewaehlt hat,
 * kommen hier vor; die Rust-Seite prueft jede Wurzel trotzdem gegen ihre Liste.
 */
export function rootForPath(ws: AgentWorkspace | null | undefined, target: unknown): string | undefined {
  if (!ws || ws.kind !== 'folder' || !ws.path) return undefined
  if (typeof target === 'string' && isAbsoluteLike(target) && !within(ws.path, target)) {
    const extra = (ws.extraPaths ?? []).find((p) => within(p, target))
    if (extra) return extra
  }
  return ws.path
}

/** Gleicher Schluessel = gleicher Ort; `D:\code` und `d:/CODE/` sind derselbe. */
export function workspaceKey(ws: AgentWorkspace | null | undefined): string {
  if (!ws || ws.kind !== 'folder' || !ws.path) return 'sandbox'
  const extras = (ws.extraPaths ?? []).map(pathKey).sort()
  return [pathKey(ws.path), ...extras].join('|')
}

/**
 * Wie bei einer Steer-Nachricht: der Wechsel beendet die Aufgabe nicht. Live
 * am Mac (Qwen 3.5 9B) hoerte das Modell nach der Notiz ohne diesen Satz auf
 * und schrieb nichts mehr, der Lauf endete mit "Task completed".
 */
const GO_ON = 'This does not end the task: go on with what the user asked, in the new place.'

/** Was das Modell liest, wenn der Nutzer waehrend des Chats den Ort aendert. */
export function workspaceChangeNote(ws: AgentWorkspace | null | undefined): string {
  if (!ws || ws.kind !== 'folder' || !ws.path) {
    return `The user changed where you work: from now on you work in this chat's own sandbox folder, not in their files. Relative paths resolve there. Files you saw earlier in another folder are not reachable any more. ${GO_ON}`
  }
  const extras = ws.extraPaths ?? []
  const lines = [
    `The user changed where you work. From now on your working folder is ${ws.path}. Relative paths (like \`.\` or \`src/app.ts\`) resolve there.`,
  ]
  if (extras.length > 0) {
    lines.push(`Extra repos you may also use, by their absolute path: ${extras.join(', ')}.`)
  }
  lines.push('Earlier listings and file contents in this chat may come from the previous folder. Look again before you rely on them.')
  lines.push(GO_ON)
  return lines.join(' ')
}
