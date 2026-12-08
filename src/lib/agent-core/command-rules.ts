/**
 * "Always allow `npm test` here" (CA K4).
 *
 * Claude Code, Codex, Cursor, Windsurf and VS Code all let the user approve a
 * command once and for the future, scoped to a project and to the command's
 * prefix, so a run that tests after every edit does not ask twenty times. LU
 * only had "ask for every command" or "stop asking for everything". These are
 * the pure rules; the store keeps them per folder (stores/commandRulesStore).
 *
 * The safety properties:
 * - A chained command is allowed only when EVERY part is (`npm test && rm -rf x`
 *   needs `rm` too). Pipes count as parts.
 * - Substitution (`$(…)`, backticks, `<(…)`), unquoted brackets and output redirection are never
 *   allowed by a rule: the part that runs or writes is not the prefix the user
 *   approved.
 * - For programs that can do anything with their arguments (rm, sudo, curl,
 *   sh, python -c …) the suggested rule is the exact command, never a prefix.
 * - The hard shell block list (lib/shell-command-classify) still applies at
 *   execution, in every mode, whatever a rule says.
 */

/** Programs whose second word is the real command (`npm test`, `git status`). */
const TWO_WORD_PROGRAMS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'deno', 'node', 'git', 'gh', 'cargo', 'go', 'pip', 'pip3', 'uv',
  'poetry', 'make', 'docker', 'kubectl', 'dotnet', 'mvn', 'gradle', 'swift', 'rustup', 'brew', 'conda',
])

/** Programs a prefix rule must never cover: their arguments ARE the action. */
const EXACT_ONLY_PROGRAMS = new Set([
  'rm', 'rmdir', 'sudo', 'su', 'doas', 'chmod', 'chown', 'dd', 'mkfs', 'curl', 'wget', 'sh', 'bash', 'zsh', 'fish',
  'eval', 'exec', 'xargs', 'env', 'ssh', 'scp', 'rsync', 'mv', 'kill', 'killall', 'pkill', 'osascript', 'open',
  'powershell', 'pwsh', 'cmd', 'reg', 'shutdown', 'reboot', 'launchctl', 'crontab',
])

/** Interpreters: a script file is a fine prefix, inline code is not. */
const INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'php', 'deno', 'bun'])
const INLINE_CODE_FLAGS = new Set(['-c', '-e', '--eval', '-p', '--print', '-'])
const LISTED = new Set([...EXACT_ONLY_PROGRAMS, ...INTERPRETERS])

/** Split on && || ; | and newlines, outside quotes. Null when the command has
 *  substitution or redirection a rule must not cover. */
export function splitCommandChain(command: string): string[] | null {
  const parts: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  const s = command.trim()
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += ch + s[++i]; continue }
      if (ch === quote) quote = null
      // Substitution inside double quotes still runs.
      if (quote === '"' && ch === '$' && s[i + 1] === '(') return null
      if (quote === '"' && ch === '`') return null
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === '\\' && i + 1 < s.length) { cur += ch + s[++i]; continue }
    if (ch === '`') return null
    if ((ch === '$' || ch === '<') && s[i + 1] === '(') return null
    // An unquoted bracket is code: a subshell in sh, a subexpression that
    // PowerShell runs in `git log (Start-Process calc)` (3.1.6).
    if (ch === '(' || ch === ')') return null
    if (ch === '>' || ch === '<') return null
    if (ch === '&' && s[i + 1] === '&') { parts.push(cur); cur = ''; i++; continue }
    if (ch === '|' && s[i + 1] === '|') { parts.push(cur); cur = ''; i++; continue }
    if (ch === '&') return null // background job: not the command that was approved
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') { parts.push(cur); cur = ''; continue }
    cur += ch
  }
  if (quote) return null
  parts.push(cur)
  const out = parts.map((p) => p.trim()).filter(Boolean)
  return out.length ? out : null
}

function words(part: string): string[] {
  return part.trim().split(/\s+/).filter(Boolean)
}

/** Leading `FOO=bar` assignments change what runs; a rule never skips them. */
function hasEnvPrefix(part: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(part.trim())
}

/**
 * The program a word names, the way the lists above spell it (3.1.6):
 * `./node_modules/.bin/vitest` → vitest, `C:\Windows\…\powershell.exe` →
 * powershell, `python3.12` → python3, `bash5` → bash. A Windows ending or a
 * version must not turn an interpreter into an unknown program that a plain
 * prefix rule covers whole. Versions are only stripped back to a listed name,
 * so `bzip2` stays `bzip2`. Mirrors `program` in agent_approval.rs.
 */
function program(w: string): string {
  const name = w.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(exe|com|cmd|bat)$/, '')
  if (LISTED.has(name)) return name
  for (const base of [name.replace(/\.[0-9.]*$/, ''), name.replace(/[0-9.]+$/, '')]) {
    if (base && LISTED.has(base)) return base
  }
  return name
}

/**
 * The rule to offer for one command, or null when only "this once" is safe.
 * `npm test -- math` → `npm test`; `python3 app.py` → `python3 app.py`;
 * `rm -rf build` → the exact command; a chain → null.
 */
export function suggestRuleFor(command: string): string | null {
  const parts = splitCommandChain(command)
  if (!parts || parts.length !== 1) return null
  const part = parts[0]
  if (hasEnvPrefix(part)) return null
  const w = words(part)
  if (w.length === 0) return null
  // `"C:\Program Files\x.exe" run`: the first word is not the program.
  if (/^["']/.test(w[0])) return null
  const prog = program(w[0])
  if (EXACT_ONLY_PROGRAMS.has(prog)) return part
  if (INTERPRETERS.has(prog)) {
    // `python3 app.py`, `node script.js`, `bun test`: the script or the
    // subcommand, never the bare interpreter.
    if (w.length < 2 || INLINE_CODE_FLAGS.has(w[1]) || w[1].startsWith('-')) return null
    return `${w[0]} ${w[1]}`
  }
  if (TWO_WORD_PROGRAMS.has(prog) && w.length >= 2 && !w[1].startsWith('-')) {
    // `npm run build` keeps the script name: `npm run` alone would allow every script.
    if ((prog === 'npm' || prog === 'pnpm' || prog === 'yarn' || prog === 'bun') && w[1] === 'run' && w[2]) {
      return `${w[0]} run ${w[2]}`
    }
    return `${w[0]} ${w[1]}`
  }
  return w[0]
}

/** Does one part fall under one rule? Prefix on whole words only. */
function partMatches(part: string, rule: string): boolean {
  const p = words(part)
  const r = words(rule)
  if (r.length === 0 || p.length < r.length) return false
  if (hasEnvPrefix(part)) return false
  const prog = program(p[0])
  // An exact-only program needs the exact command, whatever the rule looks like.
  if (EXACT_ONLY_PROGRAMS.has(prog)) return p.join(' ') === r.join(' ')
  if (INTERPRETERS.has(prog) && INLINE_CODE_FLAGS.has(p[1] ?? '')) return false
  for (let i = 0; i < r.length; i++) {
    const a = i === 0 ? program(p[i]) : p[i]
    const b = i === 0 ? program(r[i]) : r[i]
    if (a !== b) return false
  }
  return true
}

/** Windows decides the default shell (PowerShell, else bash), the same
 *  check as api/backend `isWindows`, kept here so this file stays pure. */
function hostIsWindows(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Win/.test(navigator.platform || '') || /Windows NT/.test(navigator.userAgent || '')
}

/**
 * The command is the whole call (3.1.6): no shell other than the default one,
 * no extra arguments, nothing on stdin. A rule matches the command text only,
 * so a call that also names another shell, appends arguments or feeds a
 * script on stdin runs something the rule never saw, and asks again. Mirrors
 * `plain_call` in agent_approval.rs.
 */
export function isPlainShellCall(args: Record<string, unknown> | undefined, windows = hostIsWindows()): boolean {
  const a = args ?? {}
  const def = windows ? 'powershell' : 'bash'
  const shell = typeof a.shell === 'string' ? a.shell.trim().toLowerCase() : ''
  const shellPlain = !shell || shell === def || shell === `${def}.exe`
  const extra = a.args
  const argsPlain = extra === undefined || extra === null || (Array.isArray(extra) && extra.length === 0)
  const stdinPlain = a.stdin === undefined || a.stdin === null || a.stdin === ''
  return shellPlain && argsPlain && stdinPlain
}

/** True when every part of the command is covered by one of the rules. */
export function commandAllowedByRules(command: string, rules: readonly string[]): boolean {
  if (!rules.length) return false
  const parts = splitCommandChain(command)
  if (!parts) return false
  return parts.every((part) => rules.some((rule) => partMatches(part, rule)))
}
