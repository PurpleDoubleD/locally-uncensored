// A turn that only said what it would do (3.1.4).
//
// Without thinking, a local model of about 9B often answers a task with
// "I'll search for that and open the first page" and ends its turn without a
// tool call (Qwen3.5-9B, measured 27.11.2026: 6 of 10 two-step tasks). The
// user then waits for something that never comes. The status says so: nothing
// was run. Whether the model thinks stays the user's choice (the brain).

import type { VoiceLine, VoiceToolLine } from './session-state'

/** First-person words of an action about to happen, German and English. */
const ANNOUNCES = new RegExp(
  [
    // "Ich suche…", "Ich öffne jetzt…", "Ich werde…", "Ich schaue nach…"
    String.raw`\bich\s+(?:werde\s+)?(?:jetzt\s+|gleich\s+|zuerst\s+|erst\s+(?:mal\s+)?|nun\s+)?(?:suche|schaue|sehe\s+nach|lese|liste|öffne|oeffne|hole|rufe|zeige|lade|prüfe|pruefe|starte|schreibe|erstelle|lösche|loesche|führe|fuehre|werde|mache|kopiere|verschiebe|sende|schicke)\b`,
    String.raw`\b(?:lass\s+mich|lass\s+uns|einen\s+moment)\b`,
    String.raw`\b(?:i'll|i\s+will|i\s+am\s+going\s+to|i'm\s+going\s+to|let\s+me|i'm\s+(?:now\s+)?(?:searching|looking|opening|reading|checking|fetching|listing|writing|running|loading))\b`,
  ].join('|'),
  'i',
)

/** The text sounds like a step about to be taken. */
export function announcesAction(text: string): boolean {
  return ANNOUNCES.test(text)
}

/**
 * The last turn ended with an announcement and no tool was called since the
 * user last spoke.
 */
export function unkeptPromise(lines: readonly VoiceLine[], tools: readonly VoiceToolLine[]): boolean {
  const userAt = lines.findLastIndex((line) => line.role === 'user')
  if (userAt < 0) return false
  const userId = lines[userAt].id
  // A tool of this turn hangs after the user's line or a later one.
  if (tools.some((tool) => tool.after >= userId)) return false
  const answer = lines.slice(userAt + 1).filter((line) => line.role === 'assistant').at(-1)
  return !!answer && announcesAction(answer.text)
}

/** What the status says then. */
export function unkeptPromiseHint(thinking: boolean): string {
  return thinking
    ? 'Nothing was run. Voice only said what it would do. Ask again.'
    : 'Nothing was run. Voice only said what it would do. Ask again, or switch on Thinking for tasks in several steps.'
}
