/**
 * What a shell_execute call runs besides its command (3.1.6).
 *
 * The agent chat's card showed `$ command` and nothing else, while the model
 * also sets `shell` (the program that starts), `args` (appended after the
 * command) and `stdin` (a whole script for `python3 -` or `bash -s`). So the
 * user approved a line that was not all that ran. These are the fields the
 * card shows under the command; Rust refuses another program and appended
 * arguments anyway (commands/shell.rs `check_shell_call`), the card shows
 * them so a refused call is not a mystery either.
 */

export interface ShellCallFields {
  /** The shell the call names, when it names one. */
  shell?: string
  /** Appended arguments, one per line, when there are any. */
  args?: string[]
  /** The text piped to stdin, when there is any. */
  stdin?: string
}

export function shellCallFields(args: Record<string, unknown> | undefined): ShellCallFields {
  const a = args ?? {}
  const out: ShellCallFields = {}
  if (typeof a.shell === 'string' && a.shell.trim()) out.shell = a.shell.trim()
  if (Array.isArray(a.args) && a.args.length > 0) out.args = a.args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
  else if (typeof a.args === 'string' && a.args.trim()) out.args = [a.args]
  if (typeof a.stdin === 'string' && a.stdin !== '') out.stdin = a.stdin
  else if (a.stdin !== undefined && a.stdin !== null && a.stdin !== '') out.stdin = JSON.stringify(a.stdin)
  return out
}

/** Lines of stdin shown before the rest folds away behind "show all". */
export const STDIN_PREVIEW_LINES = 12
/** Characters shown before the rest folds away, for one very long line. */
export const STDIN_PREVIEW_CHARS = 1200

/**
 * The head of a long stdin and how much is hidden. Never cut silently: the
 * card says how many characters the fold holds.
 */
export function stdinPreview(stdin: string): { head: string; hiddenChars: number } {
  let head = stdin.split('\n').slice(0, STDIN_PREVIEW_LINES).join('\n')
  if (head.length > STDIN_PREVIEW_CHARS) head = head.slice(0, STDIN_PREVIEW_CHARS)
  return { head, hiddenChars: stdin.length - head.length }
}
