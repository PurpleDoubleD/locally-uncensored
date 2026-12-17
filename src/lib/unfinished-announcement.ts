/**
 * A round that only announces the next step is not an ending (A135, GitHub #314).
 *
 * Reported on Windows 11, RTX 3060, Qwen 3.6 35B A3B, Agent with sandbox: the
 * run stopped in the middle of a project without an error. Asked why, the
 * model said it had written "STAGE 1 CONTINUED: CSS styling" after index.html
 * and never called file_write for style.css. The loop ends a run on the first
 * round without a tool call, so a line that only says what comes next ended
 * it, with the work half done.
 *
 * This file is the check for that round, alone and testable. The loop uses it
 * for a bounded push: at most ANNOUNCEMENT_CONTINUE_BUDGET times per run, and
 * never twice in a row without a tool call in between. A model that keeps announcing without acting is
 * stuck, and more pushes would only make a loop of it (A122).
 *
 * Only the end of the text counts. A long, finished answer that says "let me
 * know" or "next you could" stays an answer.
 */

/** Pushes per run. Small on purpose, see above. */
export const ANNOUNCEMENT_CONTINUE_BUDGET = 2

/** How much of the end of the text is read. */
const TAIL_CHARS = 240

/** "STAGE 1 CONTINUED", "to be continued", "Fortsetzung folgt". */
const CONTINUED_WORD = /\b(continued|continuing|to be continued|fortsetzung folgt|weiter geht'?s)\b/i

/** A short stage line with no sentence end: "STAGE 2: CSS styling", "Step 3: script.js". A dot inside a file name is no end. */
const STAGE_LINE = /^(stage|step|phase|part|stufe|schritt|teil)\s*\d+\b(?:[^.!?]|\.(?=\S)){0,60}$/i

/** An offer to the user is no announcement: "If you want, I'll add levels." */
const OFFER = /\b(if you|would you like|want me to|let me know|wenn du|wenn sie|falls|m(ö|oe)chtest du|lass(t)? (es )?mich wissen)\b/i

/** The last sentence says what the model is about to do, in English or German. */
const NEXT_ACTION = new RegExp(
  [
    // English. "let me know" and "let me explain" are no work, the verb list keeps them out.
    "\\b(now|next|then|first)?,?\\s*(let me|let's|i'll|i will|(?:i am|i'm)(?: now)? going to|time to)\\s+(now\\s+)?(also\\s+)?" +
      '(create|write|add|build|implement|continue|finish|complete|fix|update|edit|run|test|check|read|make|start|begin|move on|proceed|set up|style|save|generate|install|open|search|look|prepare|verify|inspect|examine|review|refactor|design|try|retry|list|confirm|double-check|re-?check|rewrite|redo|re-?run|do)\\b',
    '\\b(moving on|proceeding|continuing|next up|up next)\\b',
    '^(now|next)\\s*(,|:)?\\s*(the|for the|on to)\\s+\\w+',
    '^(now|next)\\s+step\\s*:',
    // German.
    '\\b(jetzt|nun|als n(ä|ae)chstes|danach|weiter mit)\\b[^.!?\\n]{0,40}\\b(erstelle|schreibe|baue|f(ü|ue)ge|mache|starte|pr(ü|ue)fe|lese|teste|speichere)\\b',
    '\\b(ich werde|ich erstelle|ich schreibe|ich baue|lass mich)\\b[^.!?\\n]{0,40}\\b(jetzt|nun|als n(ä|ae)chstes|weiter)\\b',
  ].join('|'),
  'i',
)

/**
 * True when the round ends by saying more work follows: a "continued", a
 * heading, a closing colon or dots, or an announced next action.
 */
export function announcesMoreWork(content: string): boolean {
  // Typographic apostrophes as plain ones, so "I’ll" reads as "I'll".
  const t = (content || '').replace(/[\u2018\u2019]/g, "'").trim()
  if (!t) return false
  const tail = t.slice(-TAIL_CHARS)
  const lastLine = tail.split('\n').map((l) => l.trim()).filter((l) => l && !/^(--!?>|\*\/)$/.test(l)).pop() ?? ''
  if (!lastLine) return false
  if (/:$/.test(lastLine) || /(\.\.\.|…)$/.test(lastLine)) return true
  if (CONTINUED_WORD.test(lastLine)) return true
  // An answer does not end with a heading; a round that stops at one has more to write.
  if (/^#{1,6}\s+\S/.test(lastLine)) return true
  // Nor on a bare stage line: "STAGE 2: CSS styling" ended real runs after
  // index.html (Qwen3-4B on llama.cpp, 3.1.9 drive). A sentence with its full
  // stop ("Step 3: game.js is written.") stays an answer.
  if (STAGE_LINE.test(lastLine)) return true
  // The last sentence of the tail.
  const sentences = tail.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean)
  const last = sentences.pop() ?? ''
  if (OFFER.test(last)) return false
  return NEXT_ACTION.test(last)
}

export const ANNOUNCEMENT_CONTINUE_STEER =
  'You announced the next step but called no tool, so nothing happened and the task is still open. ' +
  'Do that step now as a tool call. If the whole task is really finished, give the final answer in plain text instead.'
