import type { AgentBlock } from '../types/agent-mode'

/**
 * Where the live thought of a Code tab message goes (3.1.7, David 14.12.2026:
 * "erst Denkblock, dann Antwort", like the chat). The thought on the message
 * is the one of the newest round, so it belongs right before that round's
 * closing answer: the run of answer blocks at the very end of the transcript.
 * Returns the id of the first block of that run, or null when the transcript
 * does not end in an answer (a tool call ends it, or there is no answer);
 * then the thought stays under the transcript as before.
 *
 * `ordered` is the transcript as the Code tab renders it, sorted by time.
 */
export function liveThoughtBeforeId(ordered: AgentBlock[]): string | null {
  let first: string | null = null
  for (let i = ordered.length - 1; i >= 0; i--) {
    const b = ordered[i]
    if (b.phase !== 'answer' || b.steer) break
    first = b.id
  }
  return first
}
