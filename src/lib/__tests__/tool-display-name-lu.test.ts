/**
 * The LU tools read as LU, both letters capital, on the desktop row and on
 * the phone. The internal names stay (David, 01.12.2026: "Lu-Service").
 *
 * Run: npx vitest run src/lib/__tests__/tool-display-name-lu.test.ts
 */
import { describe, it, expect } from 'vitest'
import { LU_TOOL_DISPLAY_NAMES, upperLu } from '../tool-display-name'
import { toolCallTitle } from '../tool-call-title'
import { toolTitle } from '../../mobile/screens/agent/parts/tool-words'
import { LU_SERVICE, LU_MODELS, LU_DOWNLOAD, LU_OPEN_SETTINGS } from '../settings-tool-names'

const EXPECTED: Array<[string, string]> = [
  [LU_SERVICE, 'LU Service'],
  [LU_MODELS, 'LU Models'],
  [LU_DOWNLOAD, 'LU Download'],
  [LU_OPEN_SETTINGS, 'LU Open Settings'],
]

describe('LU tool names as a person reads them', () => {
  it('has a name for every LU action tool, keyed by its internal name', () => {
    expect(Object.keys(LU_TOOL_DISPLAY_NAMES).sort()).toEqual(EXPECTED.map(([n]) => n).sort())
  })

  it.each(EXPECTED)('%s reads as %s on the desktop row', (name, shown) => {
    expect(toolCallTitle(name, {}, 'completed').verb).toBe(shown)
    expect(toolCallTitle(name, {}, 'pending_approval').verb).toBe(`Wants to use ${shown}`)
  })

  it.each(EXPECTED)('%s reads as %s on the phone', (name, shown) => {
    expect(toolTitle(name)).toBe(shown)
  })

  it('never writes Lu, whatever the tool', () => {
    expect(toolCallTitle('lu_something_new', {}, 'completed').verb).toBe('LU something new')
    expect(toolTitle('lu_something_new')).toBe('LU something new')
    expect(upperLu('Lu service and lu models')).toBe('LU service and LU models')
  })

  it('leaves words that only contain lu alone', () => {
    expect(upperLu('Lucid lunch value')).toBe('Lucid lunch value')
    expect(toolCallTitle('git_status', {}, 'completed').verb).toBe('Git status')
  })

  it('keeps set_settings as it was', () => {
    expect(toolCallTitle('set_settings', {}, 'completed').verb).toBe('Set settings')
  })
})
