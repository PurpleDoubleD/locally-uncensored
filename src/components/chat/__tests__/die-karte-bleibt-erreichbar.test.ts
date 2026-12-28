/**
 * t10 on the box (2026-09-06, GLM 5.3, Plan mode, "Approve and run (Ask)"):
 * two staged files filled the whole coding column, the transcript below shrank
 * to a height of zero, and the shell approval card of step 3 sat behind the
 * composer where no scroll could reach it. The run waited 15 minutes on
 * "Waiting for your approval" and the customer read it as "stuck at step 2".
 *
 * Four source contracts keep that from coming back:
 *   1. the diffs that wait are not in the column at all (4.0.0: right panel),
 *   2. the transcript keeps a floor,
 *   3. the approval card scrolls itself into view when it appears,
 *   4. the Bypass description does not promise a cloud confirm that is off by
 *      default (settings.codexCloudConfirmOptIn = false).
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8')

describe('the approval card stays reachable', () => {
  it('keeps the diffs out of the column, one line stands above the transcript', () => {
    // 4.0.0: until then the list opened over the transcript and was capped at
    // 36vh. Now it is the Changes view of the right panel.
    const view = read('../CodexView.tsx')
    expect(view).toMatch(/<StagedChangesBar\b/)
    expect(view).not.toMatch(/<StagedChangesPanel\b/)
    const src = read('../StagedChangesPanel.tsx')
    const bar = src.slice(src.indexOf('export function StagedChangesBar'), src.indexOf('export function StagedChangesPanel'))
    expect(bar).not.toMatch(/StagedFile|staged-changes-list/)
    expect(read('../../panel/ChangesView.tsx')).toMatch(/<StagedChangesPanel chatId=/)
  })

  it('keeps Apply all and Reject all in a line that sticks above the diffs', () => {
    const src = read('../StagedChangesPanel.tsx')
    const panel = src.slice(src.indexOf('export function StagedChangesPanel'))
    const header = panel.indexOf('data-testid="staged-changes-header"')
    const buttons = panel.indexOf('<AllButtons')
    expect(panel.slice(0, header)).toMatch(/className="sticky top-0 [^"]*"\s*$/)
    expect(buttons).toBeGreaterThan(header)
    expect(panel.indexOf('data-testid="staged-changes-list"')).toBeGreaterThan(buttons)
  })

  it('gives the transcript a floor so no side panel can squeeze it to nothing', () => {
    const src = read('../CodexView.tsx')
    // 3.0.9: the floor sits on the wrapper that also holds the compact
    // layer rail and banner; the scroll area fills it.
    expect(src).toContain('<div className="relative flex-1 min-h-[10rem] flex flex-col">')
    expect(src).toMatch(/ref=\{scrollRef\}\s+className=\{`flex-1 min-h-0 overflow-y-auto[^`]*`\}\s+data-testid="codex-transcript"/)
  })

  it('scrolls the approval card into view the moment it exists', () => {
    const src = read('../CodexConfirmDialog.tsx')
    expect(src).toMatch(/useEffect\(\(\) => \{\s*if \(pending\) card\.current\?\.scrollIntoView\(\{ block: 'nearest' \}\)\s*\}, \[pending\]\)/)
    expect(src).toMatch(/<div ref=\{card\} className="px-1 py-0\.5" data-codex-confirm>/)
  })

  it('does not describe Bypass with a cloud confirm that is off by default', () => {
    const modes = read('../../../lib/codex-mode.ts')
    expect(modes).not.toMatch(/Cloud shell still confirms/)
    // 3.1.7 (David: "Bypass = nie fragen"): no card before web pages either.
    expect(modes).toMatch(/bypass: 'Never asks, not even before web pages\. Commands and edits land as they come'/)
    const defaults = read('../../../lib/constants.ts')
    expect(defaults).toMatch(/codexCloudConfirmOptIn: false/)
  })
})
