/**
 * A135 (GitHub #314): a round that only announces its next step must not end
 * the agent run, and the push to go on is bounded so it cannot loop (A122).
 *
 * Run: npx vitest run src/lib/__tests__/announced-step-is-no-ending-a135.test.ts
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

import {
  announcesMoreWork,
  ANNOUNCEMENT_CONTINUE_BUDGET,
  ANNOUNCEMENT_CONTINUE_STEER,
} from '../unfinished-announcement'
import { isLoopSteer } from '../loop-steers'

describe('the #314 shape: the round says what comes next and stops', () => {
  it.each([
    'index.html is written.\n\nSTAGE 1 CONTINUED: CSS styling',
    'Now let me write style.css:',
    'The board is drawn. Next, I will add the falling pieces.',
    'I’ll now create the game loop in game.js.',
    "Done with the markup. Let's continue with the scoring.",
    'Moving on to the controls.',
    '## Step 2: Styles',
    'Writing the CSS...',
    'Die Struktur steht. Jetzt erstelle ich die style.css.',
    'Als Nächstes schreibe ich die Spiellogik.',
    // PR #362 (mr-codastic): the line in a comment, and more ways to say the next step.
    '<!-- STAGE 1 CONTINUED: CSS styling -->',
    '<!--\nSTAGE 1 CONTINUED: CSS styling\n-->',
    '/*\nSTAGE 1 CONTINUED: CSS styling\n*/',
    'I am now going to write style.css.',
    "I'm now going to create script.js.",
    'Next step: create script.js.',
    'Let me inspect index.html first.',
    // 3.1.9 drive with Qwen3-4B on llama.cpp: the candidate ended the run on this last line.
    'The folder should contain the three files, but the listing is empty. Let me try listing with a pattern to confirm their existence.',
    'Let me list the folder again.',
    "I'll retry the write with the full content.",
    'Let me double-check the file names.',
    'Let me confirm that game.js is there.',
    "I'll rewrite game.js with the missing pieces.",
    // Same drive, v3.1.8 and the candidate: after index.html the round said only this, and the run ended.
    'STAGE 2: CSS styling',
    'Stage 3: script.js',
    'Step 2: style.css',
    'index.html is done.\n\nSTAGE 2 - CSS styling',
  ])('%s', (text) => {
    expect(announcesMoreWork(text)).toBe(true)
  })
})

describe('NEGATIVE CONTROL: real answers stay answers', () => {
  it.each([
    'The Tetris game is finished. Open index.html in your browser to play.',
    'All three files are written and the game runs. Let me know if you want more levels.',
    'Done. If you want, I’ll add a high score table.',
    'I created index.html, style.css and game.js. The pieces now fall faster each level.',
    'Fertig. Öffne index.html im Browser. Wenn du möchtest, baue ich noch eine Bestenliste.',
    'Here is what I changed:\n- the board\n- the scoring',
    'Let me explain how the game loop works.',
    'Here is an example:\n```js\nconsole.log(1)\n```',
    // A summary that ends on a numbered step with its result is an answer.
    'Step 3: game.js is written and the pieces fall.',
    '',
  ])('%s', (text) => {
    expect(announcesMoreWork(text)).toBe(false)
  })

  it('a long finished answer whose middle announces a step stays an answer', () => {
    const text = 'Now let me write style.css: done, see below.\n' + 'x'.repeat(400) + '\nEverything is in place and the game runs.'
    expect(announcesMoreWork(text)).toBe(false)
  })
})

describe('the push is bounded', () => {
  it('two pushes per run at most', () => {
    expect(ANNOUNCEMENT_CONTINUE_BUDGET).toBe(2)
  })

  it('the steer offers both exits, act or answer', () => {
    expect(ANNOUNCEMENT_CONTINUE_STEER).toContain('tool call')
    expect(ANNOUNCEMENT_CONTINUE_STEER).toContain('final answer')
  })

  it('the steer is known as a loop sentence, not as the user question', () => {
    expect(isLoopSteer(ANNOUNCEMENT_CONTINUE_STEER)).toBe(true)
  })
})

describe('the agent loop wiring', () => {
  const src = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../hooks/useAgentChat.ts'),
    'utf8',
  )

  it('fires only with tools offered, with budget, and not twice without a call in between', () => {
    expect(src).toMatch(
      /offeredTools\.length > 0 &&\s*\n\s*announcementContinuesRemaining > 0 &&\s*\n\s*totalCallsExecuted !== callsAtAnnouncementPush &&\s*\n\s*announcesMoreWork\(turnContent\)/,
    )
  })

  it('sits after the G16 and G17 pushes and before the run ends', () => {
    const g16 = src.indexOf('planReconcileSteer(gap)')
    const g17 = src.indexOf('content: REASONING_CONTINUE_STEER')
    const a135 = src.indexOf('content: ANNOUNCEMENT_CONTINUE_STEER')
    const end = src.indexOf('runState.content = turnContent', a135)
    expect(g16).toBeGreaterThan(0)
    expect(g17).toBeGreaterThan(g16)
    expect(a135).toBeGreaterThan(g17)
    expect(end).toBeGreaterThan(a135)
  })

  it('remembers the call count of the push, from a count a write does not reset', () => {
    expect(src).toContain('callsAtAnnouncementPush = totalCallsExecuted')
    // The repeat guard is emptied after every write; it says nothing about progress (A135, PR #362).
    expect(src).not.toMatch(/executedCallKeys\.size/)
  })
})

describe('the Code tab has the same push (3.1.7 Nachtrag)', () => {
  const src = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../hooks/useCodex.ts'),
    'utf8',
  )

  it('same budget, same steer, never twice without a tool call in between, not in a read-only turn', () => {
    expect(src).toContain('let announcementContinuesRemaining = ANNOUNCEMENT_CONTINUE_BUDGET')
    expect(src).toMatch(
      /!readOnlyTurn &&\s*\n\s*announcementContinuesRemaining > 0 &&\s*\n\s*totalCallsExecuted !== callsAtAnnouncementPush &&\s*\n\s*announcesMoreWork\(turnContent\)/,
    )
    expect(src).toContain('callsAtAnnouncementPush = totalCallsExecuted')
    // Counted per answered call: the Hermes transport sends results back as user messages.
    expect(src).not.toContain("messages.filter((m) => m.role === 'tool').length")
    expect(src).toContain("messages.push({ role: 'user', content: ANNOUNCEMENT_CONTINUE_STEER })")
  })

  it('sits after the narration nudge and the plan check, before the run ends', () => {
    const nudge = src.indexOf("diagLog('continue-nudge'")
    const g16 = src.indexOf("diagLog('plan-reconcile-steer'")
    const a135 = src.indexOf('content: ANNOUNCEMENT_CONTINUE_STEER')
    const end = src.indexOf("diagLog('break-no-toolcalls'", a135)
    expect(nudge).toBeGreaterThan(0)
    expect(g16).toBeGreaterThan(nudge)
    expect(a135).toBeGreaterThan(g16)
    expect(end).toBeGreaterThan(a135)
  })
})
