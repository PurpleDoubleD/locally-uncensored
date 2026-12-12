/**
 * Der Agent arbeitet am ganzen Rechner (3.1.7, Davids Go vom 12.12.2026).
 *
 * David, Windows, Qwen 4 35B: "der agent arbeitet IMMER nur in einer box bzw
 * folder, sachen wie python und powershell kann er garnicht ausfuehren, das
 * ist kein richtiger agent". Ziel: "genau, wie du", also wie Claude Code.
 *
 * Bis 3.1.6 war der Ordner des Chats eine harte Grenze: die Dateiwerkzeuge
 * lehnte Rust ab ("Path escapes the allowed workspace"), die Befehlszeile das
 * Tor in shell-scope.ts, und keine Stufe hob das auf, Bypass auch nicht.
 *
 * Jetzt:
 *  - Der Agent startet im gewaehlten Ordner. Weitere Ordner (extraPaths) zaehlen
 *    als innen.
 *  - Ausserhalb darf er lesen, schreiben und Befehle starten. Wie oft er fragt,
 *    sagt die Stufe des Aufrufs (`reachStage`):
 *      ask    Karte vor Befehlen und Aenderungen (das tut schon die Stufe der
 *             Kategorie), und ausserhalb der Ordner auch vor dem Lesen. Mit
 *             "Allow outside for this chat" faellt die Karte fuer das Lesen weg.
 *      auto   Karte nur bei Riskantem: Loeschen oder Ueberschreiben ausserhalb,
 *             System- und Programmordner aendern, Registry schreiben,
 *             Rechte erhoehen.
 *      bypass keine Karte.
 *  - Hart in jeder Stufe: Schluessel, Token, Passwortspeicher, Browserprofile
 *    (secret-paths.ts in TypeScript, whole_computer_closed in Rust).
 *  - Mit der Sandbox an (Einstellungen, Agent) gilt die alte Ordnergrenze, und
 *    ebenso fuer einen Zug vom gekoppelten Handy oder einen Waechter: die
 *    duerfen nicht mehr als vorher.
 *
 * Die Pfadfragen beantwortet Rust (`fs_reach_info`): ob ein Pfad in einem der
 * Ordner liegt, ob er geschlossen ist und ob er ein System- oder Programmordner
 * ist. Hier liegt, was ohne Rust zu sagen ist: welche Woerter eines Befehls
 * Pfade sind, welche Verben aendern, und was daraus fuer die Karte folgt.
 */
import type { PermissionLevel } from '../api/mcp/types'

/**
 * Woerter eines Befehls, Zitate getrennt gehalten. Grob mit Absicht, wie in
 * shell-scope.ts; dazu ein `\ ` (bash) als Leerzeichen im Wort, damit
 * `~/Library/Application\ Support` ein Pfad bleibt.
 */
function shellWords(command: string): Array<{ text: string; quoted: boolean }> {
  const out: Array<{ text: string; quoted: boolean }> = []
  const re = /"([^"]*)"|'([^']*)'|((?:\\ |[^\s;|&()<>])+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(command))) {
    if (m[1] !== undefined) out.push({ text: m[1], quoted: true })
    else if (m[2] !== undefined) out.push({ text: m[2], quoted: true })
    else out.push({ text: m[3].replace(/\\ /g, ' '), quoted: false })
  }
  return out
}

export type ReachStage = 'ask' | 'auto' | 'bypass'
export type ReachMode = 'computer' | 'folder'
/**
 * outside-change: loeschen oder ueberschreiben ausserhalb der Ordner.
 * system: ein System- oder Programmordner wird geaendert, oder ein Werkzeug
 *   des Systems (Dienste, Platten, Startplanung).
 * registry: in die Windows-Registry schreiben.
 * elevation: Rechte erhoehen (sudo, RunAs).
 */
export type ReachRisk = 'outside-change' | 'system' | 'registry' | 'elevation'

/** Was Rust ueber einen Pfad sagt. */
export interface PathFacts {
  inside: boolean
  /** Hart geschlossen, mit dem Grund. */
  secret?: string | null
  /** System- oder Programmordner. */
  system?: boolean
  exists?: boolean
}
export type PathJudge = (path: string) => Promise<PathFacts>

export interface ReachFacts {
  /** Pfade ausserhalb der Ordner, wie das Modell sie schrieb. */
  outside: string[]
  /** Der erste hart geschlossene Pfad. */
  secret: { path: string; why: string } | null
  risks: ReachRisk[]
}

export const NO_REACH: ReachFacts = { outside: [], secret: null, risks: [] }

/**
 * Die Stufe dieses einen Aufrufs. Im Code-Tab ist es das Preset, im
 * Agent-Chat Bypass oder die Stufe der Kategorie (Auto oder Ask First), so
 * wie der Nutzer sie in den Einstellungen gesetzt hat.
 */
export function reachStage(d: {
  agentBypass?: boolean
  codexMode: string | null
  categoryLevel: PermissionLevel
  override?: PermissionLevel
}): ReachStage {
  if (d.codexMode !== null) return d.codexMode === 'bypass' ? 'bypass' : 'ask'
  if (d.agentBypass) return 'bypass'
  return (d.override ?? d.categoryLevel) === 'auto' ? 'auto' : 'ask'
}

// ── Pfade in einem Befehl ──

/** Geraete, Temp, Programme des Systems: kein "ausserhalb", nichts zu fragen. */
const NEUTRAL = [
  /^\/dev\/(null|stdin|stdout|stderr|tty|zero|u?random)$/i,
  /^\/(private\/)?tmp(\/|$)/i,
  /^\/var\/folders\//i,
  /^nul$/i,
  /^\$null$/i,
]
/** Programme lesen und starten ist kein Ausflug: /usr/bin/python3, /opt/homebrew/bin/node. */
const RUN_ONLY = [
  /^\/(usr\/(local\/)?|opt\/homebrew\/)?s?bin\//,
  /^\/usr\/bin\/env$/,
]

/** Ein Anfang, der auf das Home oder eine Umgebungsvariable zeigt. */
const HOME_START = /^(~(?=[\\/]|$)|\$\{?HOME\}?|\$\{?env:[A-Za-z_]+\}?|%[A-Za-z_]+%)/i
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/]|\\\\)/
/** Ein Laufwerk allein, `C:` oder `C:\`. */
const DRIVE_ONLY = /^[A-Za-z]:[\\/]?$/

function pathOf(word: string): string | null {
  const w = word.replace(/^[0-9]?>>?/, '').replace(/^-{1,2}[\w-]+=/, '')
  if (!w) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return null
  // Schalter von Windows-Programmen sind keine Pfade: `/v`, `/s`, `/MIR`, `/d:x`.
  if (/^\/[A-Za-z?]{1,2}(:.*)?$/.test(w) || /^\/[A-Z0-9]{2,}(:.*)?$/.test(w) || /^\/[A-Za-z]+:/.test(w)) return null
  if (HOME_START.test(w) || ABSOLUTE.test(w) || DRIVE_ONLY.test(w)) return w
  if (/(^|[\\/])\.\.([\\/]|$)/.test(w)) return w
  return null
}

/**
 * Die Pfade, die ein Befehl nennt: absolut, ab dem Home, ab einer Variablen,
 * mit `..`. Ein zitiertes "/api/v1" ist ein Suchmuster und kein Pfad, ausser
 * es beginnt wie ein Ordner des Systems.
 */
export function commandPaths(command: string): string[] {
  const out: string[] = []
  for (const { text, quoted } of shellWords(command)) {
    const p = pathOf(text)
    if (!p) continue
    if (quoted && p.startsWith('/') && !/^\/(Users|home|root|Volumes|mnt|media|etc|var|private|Library|System|Applications|opt|srv|usr|bin|sbin|boot)(\/|$)/.test(p)) continue
    if (NEUTRAL.some((r) => r.test(p))) continue
    out.push(p)
  }
  return [...new Set(out)]
}

/** Pfade in Code (Python fuer code_execute, ein Skript auf stdin). */
export function codePaths(code: string): string[] {
  const out: string[] = []
  if (/expanduser\(|Path\.home\(|os\.environ(\.get)?\(?\[?["'](HOME|USERPROFILE)["']|getenv\(["'](HOME|USERPROFILE)["']/.test(code)) out.push('~')
  const re = /["'`]((?:~|\/|[A-Za-z]:[\\/]|\\\\|%[A-Za-z_]+%|\$HOME)[^"'`\n]*)["'`]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(code))) {
    const p = m[1]
    if (NEUTRAL.some((r) => r.test(p))) continue
    out.push(p)
  }
  return [...new Set(out)]
}

// ── Was ein Befehl tut ──

const B = String.raw`(?:^|[\s;&|(\`{])`
const E = String.raw`(?=[\s;&|)}]|$)`
const word = (alts: string) => new RegExp(`${B}(?:${alts})${E}`, 'i')

/** Loescht, verschiebt oder ueberschreibt. */
const DESTRUCTIVE = word([
  'rm', 'rmdir', 'del', 'erase', 'rd', 'unlink', 'shred', 'srm', 'mv', 'move', 'cp', 'copy', 'xcopy', 'robocopy',
  'rsync', 'dd', 'truncate', 'ditto', 'ren', 'rename',
  'Remove-Item', 'ri', 'Move-Item', 'mi', 'Copy-Item', 'cpi', 'Rename-Item', 'rni', 'Set-Content', 'Out-File',
  'Clear-Content', 'clc', 'Clear-Item', 'cli',
].join('|'))
const SED_IN_PLACE = /(^|[\s;&|(])sed\s+(-[a-zA-Z]*i|--in-place)/
const TEE_OVERWRITE = /(^|[\s;&|])(tee|Tee-Object)(?![^;&|]*\s(-a|--append|-Append)\b)\s/i
/** Aendert, ohne zu loeschen: anlegen, Rechte, Links. */
const CHANGING = word([
  'mkdir', 'md', 'touch', 'chmod', 'chown', 'chgrp', 'chflags', 'ln', 'install', 'New-Item', 'ni', 'Add-Content', 'ac',
  'Set-ItemProperty', 'sp', 'New-ItemProperty', 'Set-Acl', 'icacls', 'cacls', 'takeown', 'attrib', 'xattr',
].join('|'))

const ELEVATION = [
  word('sudo|doas|pkexec|gsudo|runas'),
  /(^|[\s;&|(])su(\s+-|\s+root|\s*$|\s*[;&|])/,
  /-Verb\s+['"]?RunAs/i,
  /with administrator privileges/i,
]
const REGISTRY = [
  /(^|[\s;&|(])reg(\.exe)?\s+(add|delete|import|load|unload|restore|copy|save)\b/i,
  /(^|[\s;&|(])regedit(\.exe)?\b[^;&|]*\s[/-]s\b/i,
  /(Set|New|Remove|Rename|Clear|Move|Copy)-Item(Property)?\b[^;&|]*(HKLM|HKCU|HKCR|HKU|HKCC|HKEY_[A-Z_]+|Registry::)/i,
  /(^|[\s;&|(])(ri|ni|sp|rni)\s+[^;&|]*\b(HKLM|HKCU|HKCR|HKU):/i,
]
/** Werkzeuge, die das System selbst umstellen. */
const SYSTEM_TOOLS = [
  /(^|[\s;&|(])(bcdedit|diskpart|mkfs(\.\w+)?|fdisk|parted|csrutil|nvram|systemsetup|spctl|kextload|update-grub)\b/i,
  /(^|[\s;&|(])format(\.com)?\s+[a-z]:/i,
  /(^|[\s;&|(])diskutil\s+(erase\w*|partition\w*|unmount\w*|apfs)\b/i,
  /(^|[\s;&|(])launchctl\s+(load|unload|bootstrap|bootout|enable|disable)\b/i,
  /(^|[\s;&|(])systemctl\s+(enable|disable|stop|mask|daemon-reload)\b/i,
  /(^|[\s;&|(])schtasks(\.exe)?\s+\/(create|delete|change)\b/i,
  /(^|[\s;&|(])sc(\.exe)?\s+(create|delete|config|stop)\b/i,
  /(Set|Stop|New|Remove)-Service\b/i,
  /(Set-MpPreference|Add-MpPreference|Set-ExecutionPolicy\s+[^;&|]*-Scope\s+LocalMachine)/i,
]

/** Die Ziele von `>`: was dort steht, wird ueberschrieben. `>>` haengt nur an, `2>&1` lenkt um. */
export function overwriteTargets(command: string): string[] {
  const out: string[] = []
  const re = /(?:^|[^>&\d])\d?>(?![>&])\s*("([^"]+)"|'([^']+)'|([^\s;&|)]+))/g
  let m: RegExpExecArray | null
  while ((m = re.exec(command))) {
    const t = m[2] ?? m[3] ?? m[4]
    if (t && !NEUTRAL.some((r) => r.test(t))) out.push(t)
  }
  return out
}

const CODE_DESTRUCTIVE = /\b(os\.(remove|unlink|rmdir|removedirs|rename|replace|truncate)|shutil\.(rmtree|move|copy\w*)|send2trash)\b|\.(unlink|rmdir|rename|replace|write_text|write_bytes)\(|open\([^)]*,\s*['"][wx]|fs\.(rm|rmSync|unlink\w*|writeFile\w*|rename\w*)\b|Remove-Item|rm\s+-/
const CODE_CHANGING = /\b(os\.(mkdir|makedirs|chmod|chown|symlink)|shutil\.\w+)\b|open\([^)]*,\s*['"]a|\.(mkdir|touch|chmod)\(/

export interface CommandShape {
  destructive: boolean
  changing: boolean
  elevation: boolean
  registry: boolean
  systemTool: boolean
}

export function commandShape(command: string): CommandShape {
  const destructive = DESTRUCTIVE.test(command) || SED_IN_PLACE.test(command) || TEE_OVERWRITE.test(command)
    || overwriteTargets(command).length > 0
  return {
    destructive,
    changing: destructive || CHANGING.test(command) || />>/.test(command),
    elevation: ELEVATION.some((r) => r.test(command)),
    registry: REGISTRY.some((r) => r.test(command)),
    systemTool: SYSTEM_TOOLS.some((r) => r.test(command)),
  }
}

export function codeShape(code: string): CommandShape {
  const destructive = CODE_DESTRUCTIVE.test(code)
  return {
    destructive,
    changing: destructive || CODE_CHANGING.test(code),
    elevation: ELEVATION.some((r) => r.test(code)),
    registry: /winreg\.(SetValue|CreateKey|DeleteKey|DeleteValue)/.test(code) || REGISTRY.some((r) => r.test(code)),
    systemTool: SYSTEM_TOOLS.some((r) => r.test(code)),
  }
}

// ── Welche Werkzeuge was anfassen ──

export const READ_PATH_TOOLS: ReadonlySet<string> = new Set(['file_read', 'file_list', 'file_search', 'image_read'])
export const WRITE_PATH_TOOLS: ReadonlySet<string> = new Set(['file_write', 'file_edit'])
const SHELL_TOOLS: ReadonlySet<string> = new Set(['shell_execute', 'shell_execute_background', 'run_tests'])
const CODE_TOOLS: ReadonlySet<string> = new Set(['code_execute'])

/** Werkzeuge, bei denen diese Datei mitredet. Alle anderen fassen keinen Pfad an. */
export function touchesPaths(toolName: string): boolean {
  return READ_PATH_TOOLS.has(toolName) || WRITE_PATH_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName) || CODE_TOOLS.has(toolName)
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * Was ein Aufruf ausserhalb der Ordner anfasst, und wie riskant das ist.
 * `judge` ist Rusts Antwort fuer einen Pfad; ein Fehler dort zaehlt als
 * ausserhalb und nicht geschlossen (die Werkzeuge pruefen beim Lauf noch
 * einmal, Rust fuer die Dateien, secret-paths fuer alles).
 */
export async function assessReach(toolName: string, args: Record<string, unknown> | undefined, judge: PathJudge): Promise<ReachFacts> {
  const a = args ?? {}
  if (!touchesPaths(toolName)) return NO_REACH
  const facts = new Map<string, PathFacts>()
  const ask = async (p: string): Promise<PathFacts> => {
    const known = facts.get(p)
    if (known) return known
    let f: PathFacts
    try { f = await judge(p) } catch { f = { inside: false } }
    facts.set(p, f)
    return f
  }
  const outside: string[] = []
  let secret: ReachFacts['secret'] = null
  const risks = new Set<ReachRisk>()
  const note = (p: string, f: PathFacts) => {
    if (f.secret && !secret) secret = { path: p, why: f.secret }
    if (!f.inside && !RUN_ONLY.some((r) => r.test(p))) outside.push(p)
  }

  if (READ_PATH_TOOLS.has(toolName) || WRITE_PATH_TOOLS.has(toolName)) {
    const p = str(a.path).trim()
    if (!p) return NO_REACH
    const f = await ask(p)
    note(p, f)
    if (WRITE_PATH_TOOLS.has(toolName) && !f.inside) {
      if (f.system) risks.add('system')
      // file_edit aendert eine Datei, die es gibt; file_write ueberschreibt nur, wenn es sie gibt.
      else if (toolName === 'file_edit' || f.exists) risks.add('outside-change')
    }
    return { outside: [...new Set(outside)], secret, risks: [...risks] }
  }

  const isCode = CODE_TOOLS.has(toolName)
  const text = isCode ? str(a.code) : str(a.command)
  const script = str(a.stdin)
  const shape = isCode ? codeShape(text) : commandShape(text)
  const scriptShape = script ? codeShape(script) : null
  const paths = isCode ? codePaths(text) : commandPaths(text)
  if (script) paths.push(...codePaths(script))
  const cwd = str(a.cwd).trim()
  if (cwd && (ABSOLUTE.test(cwd) || HOME_START.test(cwd) || cwd.includes('..'))) paths.push(cwd)

  const destructive = shape.destructive || !!scriptShape?.destructive
  const changing = shape.changing || !!scriptShape?.changing
  if (shape.elevation || scriptShape?.elevation) risks.add('elevation')
  if (shape.registry || scriptShape?.registry) risks.add('registry')
  if (shape.systemTool || scriptShape?.systemTool) risks.add('system')
  const targets = new Set(isCode ? [] : overwriteTargets(text))

  for (const p of [...new Set(paths)]) {
    const f = await ask(p)
    note(p, f)
    if (f.system && changing) risks.add('system')
    else if (!f.inside && !f.system && (destructive || targets.has(p))) risks.add('outside-change')
  }
  // Ein `>` auf einen relativen Pfad bleibt im Ordner, das ist der Normalfall.
  return { outside: [...new Set(outside)], secret, risks: [...risks] }
}

/** Was eine Karte braucht, oder null: keine Karte von hier. */
export interface ReachAsk {
  outside: string[]
  risks: ReachRisk[]
}

/** Erlaubt "Allow outside for this chat" das hier? Nur Ausfluege, nie System, Registry oder Rechte. */
export function chatAllowanceCovers(risks: readonly ReachRisk[]): boolean {
  return risks.every((r) => r === 'outside-change')
}

/**
 * Braucht dieser Aufruf eine Karte wegen des Ortes? Die Karte der Stufe
 * (Ask First vor Befehlen und Aenderungen) kommt unabhaengig davon; diese hier
 * kommt dazu, wo die Stufe allein nicht fragen wuerde.
 */
export function reachAsks(stage: ReachStage, facts: ReachFacts, chatAllowed: boolean): ReachAsk | null {
  if (stage === 'bypass') return null
  if (facts.secret) return null // der Aufruf wird abgelehnt, eine Karte waere sinnlos
  const hard = facts.risks.filter((r) => r !== 'outside-change')
  if (hard.length) return { outside: facts.outside, risks: facts.risks }
  if (chatAllowed) return null
  if (stage === 'auto') return facts.risks.length ? { outside: facts.outside, risks: facts.risks } : null
  return facts.outside.length || facts.risks.length ? { outside: facts.outside, risks: facts.risks } : null
}

const RISK_WORDS: Record<ReachRisk, string> = {
  'outside-change': 'deletes or overwrites something outside the chat\'s folders',
  system: 'changes a system or program folder, or the system itself',
  registry: 'writes to the Windows registry',
  elevation: 'asks for administrator rights',
}

/** Die Zeile auf der Karte. */
export function reachCardLine(ask: ReachAsk): string {
  const parts: string[] = []
  if (ask.risks.length) parts.push(`This ${ask.risks.map((r) => RISK_WORDS[r]).join(', and ')}.`)
  if (ask.outside.length) {
    const shown = ask.outside.slice(0, 3).join(', ') + (ask.outside.length > 3 ? ` and ${ask.outside.length - 3} more` : '')
    parts.push(`Outside the chat's folders: ${shown}`)
  }
  return parts.join(' ')
}

// ── Was das Modell liest ──

/**
 * Die Saetze ueber den Ort fuer den Systemprompt. `stage` ist, was fuer
 * diesen Chat gerade gilt: Bypass, Ask (der Agent-Chat ohne Bypass, mit den
 * Stufen der Einstellungen) oder ein Preset des Code-Tabs.
 */
export function reachPromptLine(mode: ReachMode, stage: 'ask' | 'bypass' | 'plan', lean = false): string {
  if (mode === 'folder') {
    return lean
      ? '- PATHS: you are kept in your folder. Use relative paths (e.g. `package.json`, `.`). Paths outside your folders are refused.'
      : '- PATHS: the user keeps you in your folder (the agent sandbox is on). Use paths relative to your working directory (e.g. `package.json`, `src/app.ts`, `.` for the current folder). Paths outside your folders are refused, absolute ones included, and so are commands that name them. To list the current folder, use file_list with path `.`.'
  }
  const asks = stage === 'bypass'
    ? 'Bypass is on: your calls run without asking.'
    : stage === 'plan'
      ? 'This run is read only: look, do not change.'
      : 'Commands and changes can wait for the user\'s approval on a card, and so can anything outside your folders. A rejected call is the user\'s answer: do not try to work around it.'
  if (lean) {
    return `- PATHS: relative paths resolve in your working folder. You may also use absolute paths anywhere on this computer (e.g. \`~/Desktop/x.py\`). python, pip, node and git run normally in shell_execute. ${asks} Key, token, password and browser folders are always refused.`
  }
  return `- WHERE YOU WORK: you start in your working folder, and relative paths (e.g. \`package.json\`, \`src/app.ts\`, \`.\`) resolve there. You are not locked in: you may read, write and run commands anywhere on this computer by absolute path, e.g. \`~/Desktop/notes.txt\` or \`C:\\Users\\<name>\\Desktop\\notes.txt\`. python, pip, node and git run normally through shell_execute. ${asks} Folders with keys, tokens, passwords and browser profiles are always refused, do not try them. Stay with what the task needs, do not search the whole disk.`
}

/** Was das Modell liest, wenn ein Aufruf einen geschlossenen Ort nennt. */
export function closedRefusal(hit: { path: string; why: string }): string {
  return `Refused: "${hit.path}" is ${hit.why}. LU never lets the agent read or change it, in any approval mode. `
    + 'Do not try another way to reach it. Carry on without it, or say in your answer what you could not reach.'
}
