/**
 * The folder of a chat can change without the agent: by the user's own shell
 * in the drawer, or by another program. Nobody tells the panel, so it looks
 * again when something may have happened: after the shell printed something (a
 * command that is over prints at least the prompt), and when the user comes
 * back to the window. A log that never ends is one look in two seconds.
 */
import { useCodexStore } from '../../stores/codexStore'

/** The end of a command and its last output are not the same moment. */
const SETTLE_MS = 400
const EVERY_MS = 2000

let timer: ReturnType<typeof setTimeout> | undefined
let last = 0

export function folderMayHaveChanged(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = undefined
    last = Date.now()
    useCodexStore.getState().bumpFileTreeVersion()
  }, Math.max(SETTLE_MS, last + EVERY_MS - Date.now()))
}
