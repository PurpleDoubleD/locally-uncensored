/**
 * A step the agent's folder limit stopped, said once in plain words (3.1.8).
 *
 * David, 14.12.2026: with the agent sandbox on, a read, a write or a command
 * outside the chat's folders failed with a different sentence at each of
 * four places (the shell gate in lib/shell-scope.ts, the Rust file jail, the
 * note of the system sandbox, the closed places in lib/secret-paths.ts), and
 * the step card said nothing the user could act on. Now every one of them is
 * described by one `AgentBlock`, and the card and the model read the same
 * words: what the agent wanted, where, and why it was stopped.
 *
 * The block is made by LU's own gate code from the call's arguments and from
 * structured answers of Rust (the `sandboxBlocked` flag of a command), never
 * from the words in a tool's output. A file or a command that prints such a
 * sentence makes no block and no button (lib/agent-block-live.ts).
 */

/** Where the stop came from. */
export type BlockSource =
  /** LU's gate in front of a command or code (lib/shell-scope.ts). */
  | 'gate'
  /** The Rust file jail: "Path escapes the allowed workspace". */
  | 'jail'
  /** The system sandbox stopped a running command. No path is known. */
  | 'os'
  /** Keys, tokens, passwords, browser data, LU's own data: closed in every mode. */
  | 'closed'

export type BlockAction = 'read' | 'change' | 'list' | 'search' | 'run' | 'code'

export interface AgentBlock {
  source: BlockSource
  action: BlockAction
  /** The place as the call named it. Absent for a block of the system sandbox. */
  path?: string
  /** A command that named the home folder or the disk itself. */
  where?: 'home' | 'root'
  /** For a closed place: what it holds. */
  holds?: string
  /**
   * Who keeps the agent in its folder: the sandbox switch, or a turn from the
   * paired phone or a watcher (lib/remote-turn-caps.ts).
   */
  keptBy: 'sandbox' | 'remote'
}

/** What the tool does, in the words of the card. */
export function actionOf(toolName: string): BlockAction {
  switch (toolName) {
    case 'file_write':
    case 'file_edit':
      return 'change'
    case 'file_list':
      return 'list'
    case 'file_search':
      return 'search'
    case 'shell_execute':
      return 'run'
    case 'code_execute':
      return 'code'
    default:
      return 'read'
  }
}

const VERB: Record<BlockAction, string> = {
  read: 'read',
  change: 'change',
  list: 'list',
  search: 'search in',
  run: 'run a command on',
  code: 'run code on',
}

function placeOf(b: AgentBlock): string {
  if (b.where === 'home') return 'your home folder'
  if (b.where === 'root') return 'the whole disk'
  return b.path ? `"${b.path}"` : 'a place outside its folder'
}

/** The line on the step card: what, where, why. The model reads it too. */
export function blockLine(b: AgentBlock): string {
  if (b.source === 'closed') {
    return `The agent wanted to ${VERB[b.action]} ${placeOf(b)}. That place holds ${b.holds ?? 'keys, tokens or passwords'}, and LU keeps it closed in every mode.`
  }
  if (b.source === 'os') {
    const what = b.action === 'code' ? 'this code' : 'this command'
    return `The agent sandbox stopped ${what}: it tried to reach a place outside the agent's folder. In the sandbox the agent writes only in its folder, and key and token folders are closed.`
  }
  const why = b.keptBy === 'remote'
    ? 'and a turn from the paired phone or a watcher always stays in its folder'
    : 'and the agent sandbox keeps it in its folder'
  return `The agent wanted to ${VERB[b.action]} ${placeOf(b)}. That is outside its folders, ${why}.`
}

/**
 * What the model gets as the result of the stopped call: the card's line, and
 * what to do now. `offered`: the card shows a button for this block, so a
 * grant may follow, and the model is told it will hear of it.
 */
export function blockResult(b: AgentBlock, offered: boolean): string {
  const line = blockLine(b)
  if (b.source === 'closed') {
    return `Refused: ${line} Do not try another way to reach it. Carry on without it, or say in your answer what you could not reach.`
  }
  const ask = offered
    ? ' The user can allow it with a button on this step. If they do, you will be told to repeat the step.'
    : ''
  const next = b.source === 'os'
    ? ' Until then work inside your folder. If what you need is not there, stop and say so in your answer.'
    : ' Until then do not try another way to reach it: use paths inside your folders (the user keeps you there in Settings → Agent). If what you need is not there, stop searching and say so in your answer.'
  return `Refused: ${line}${ask}${next}`
}

/** The message that sends the agent back to the blocked step after a grant. */
export function continueAfterGrant(grant: { folder: string } | { computer: true }): string {
  return 'folder' in grant
    ? `Allowed ${grant.folder} for this chat. Repeat the step that was blocked.`
    : 'You may work on the whole computer now. Repeat the step that was blocked.'
}
