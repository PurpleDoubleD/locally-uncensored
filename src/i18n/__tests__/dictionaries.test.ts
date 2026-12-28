/**
 * GH #288: the dictionaries stay whole, and the translated parts of the app
 * do not grow new English text past them.
 *
 *  1. it.ts has every key of en.ts and no other, each with text and with the
 *     same `{slots}`. The compiler holds the first half already
 *     (`Record<MessageKey, string>`); this test says it in words and also
 *     catches an empty text or a lost slot, which the compiler cannot.
 *  2. Every settings section the rail can show has a heading key, and its
 *     English text is the section's title, so English reads as before.
 *  3. The files that are translated carry no plain English in a `title`,
 *     `aria-label` or `placeholder`, and no plain English text between two
 *     tags. A new label there goes through `en.ts`, or this goes red.
 *
 * Run: npx vitest run src/i18n/__tests__/dictionaries.test.ts
 */
import { describe, it as test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { en, type MessageKey } from '../en'
import { it } from '../it'
import { SECTION_LABEL_KEYS, sectionsFor, type SettingsSectionFlags } from '../../components/settings/settings-nav'
import type { SettingsTab } from '../../lib/settings-reset'

const slots = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()

describe('it.ts against en.ts', () => {
  const enKeys = Object.keys(en).sort()
  const itKeys = Object.keys(it).sort()

  test('no key of en.ts is missing in it.ts', () => {
    expect(enKeys.filter((k) => !(k in it))).toEqual([])
  })

  test('it.ts has no key that en.ts does not know', () => {
    expect(itKeys.filter((k) => !(k in en))).toEqual([])
  })

  test('every text is there and keeps the slots of the English one', () => {
    for (const key of enKeys as MessageKey[]) {
      expect(it[key].trim(), key).not.toBe('')
      expect(slots(it[key]), key).toEqual(slots(en[key]))
    }
  })

  test('and is read: it.ts is not English with an Italian name', () => {
    const same = (enKeys as MessageKey[]).filter((k) => it[k] === en[k])
    // Words that are the same in both (Chat, Benchmark, Hardware, Privacy ...).
    expect(same.length).toBeLessThan(enKeys.length / 10)
  })
})

describe('settings sections have a heading key', () => {
  const FLAGS: (keyof SettingsSectionFlags)[] = ['gpuPicker', 'builtinExpert', 'comfyui', 'agentMode', 'agentWorkflows', 'mediaTimeouts', 'chatTimeout', 'watchers']
  const TABS: SettingsTab[] = ['general', 'backends', 'agent', 'voice-remote']
  const page = readFileSync(resolve(__dirname, '../../components/settings/SettingsPage.tsx'), 'utf8')
  const literals = [...page.matchAll(/<Section title="([^"]+)"/g)].map((m) => m[1])

  const allTitles = new Set<string>(literals)
  for (const on of [true, false]) {
    const flags = Object.fromEntries(FLAGS.map((f) => [f, on])) as unknown as SettingsSectionFlags
    for (const tab of TABS) for (const title of sectionsFor(tab, flags)) allTitles.add(title)
  }

  test('reads real titles', () => {
    expect(literals.length).toBeGreaterThan(30)
    expect(allTitles.has('Updates')).toBe(true)
  })

  test('each title has a key, and its English is the title', () => {
    for (const title of allTitles) {
      const key = SECTION_LABEL_KEYS[title]
      expect(key, title).toBeTruthy()
      expect(en[key], title).toBe(title)
    }
  })

  test('the map names no section that is gone', () => {
    expect(Object.keys(SECTION_LABEL_KEYS).filter((t) => !allTitles.has(t))).toEqual([])
  })
})

// Names that are the same in every language.
const NAMES = new Set(['LU', 'LIVE', 'LAN', 'Internet', 'Cloud', 'QR', '/compact', 'localhost:5173'])
const hasWords = (s: string) => /[A-Za-z]{2,}/.test(s) && !NAMES.has(s.trim())

/** Comments say why, in any language, and are not shown. */
const withoutComments = (src: string) => src
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')

/** `title`, `aria-label` and `placeholder` with English written into them. */
function plainAttributes(src: string): string[] {
  return [...withoutComments(src).matchAll(/\b(title|aria-label|placeholder)="([^"]*)"/g)]
    .filter((m) => hasWords(m[2]))
    .map((m) => `${m[1]}="${m[2]}"`)
}

/** English text between tags: on the line of its tags, or alone on a line before the closing tag. */
function plainText(src: string): string[] {
  const code = withoutComments(src)
  const inline = [...code.matchAll(/>([^<>{}\n`'"=]+)<\//g)].map((m) => m[1])
  const alone = [...code.matchAll(/>[ \t]*\n[ \t]*([A-Za-z][^<>{}\n`'"=;()]*)\n[ \t]*<\//g)].map((m) => m[1])
  return [...inline, ...alone].filter(hasWords).map((s) => s.trim())
}

describe('no new plain English in the translated files', () => {
  const FILES = [
    'components/layout/Header.tsx',
    'components/layout/Sidebar.tsx',
    'components/chat/ChatInput.tsx',
    'components/ui/ErrorBoundary.tsx',
    // The right panel and its pages.
    'components/panel/ChangesView.tsx',
    'components/panel/CodeText.tsx',
    'components/panel/FileTree.tsx',
    'components/panel/Overview.tsx',
    'components/panel/PaneRow.tsx',
    'components/panel/PanelToggle.tsx',
    'components/panel/PreviewView.tsx',
    'components/panel/ResultsView.tsx',
    'components/panel/SidePanel.tsx',
    'components/panel/Tasks.tsx',
    'components/panel/TerminalDrawer.tsx',
    'components/panel/TerminalScreen.tsx',
    'components/panel/parts.tsx',
    'components/chat/FilePreview.tsx',
    'components/chat/HtmlPreviewFrame.tsx',
    'components/chat/HtmlPreviewPanel.tsx',
    'components/chat/PlanApprovalBar.tsx',
    'components/chat/RAGPanel.tsx',
    'components/chat/StagedChangesPanel.tsx',
  ]
  const read = (rel: string) => readFileSync(resolve(__dirname, '..', '..', rel), 'utf8')

  test('NEGATIVE CONTROL: the scan finds the English these files carried before', () => {
    const before = [
      '<button aria-label="Send message" title="Pick or install a model first">',
      '  <span>New Chat</span>',
      '<p className="x">Something went wrong</p>',
      '          >',
      '            Retry',
      '          </button>',
      '<input placeholder="Search..." />',
      '{/* <span>Only a comment</span> */}',
      '<span>{tr(\'sidebar.newChat\')}</span>',
      '<span>LIVE</span>',
    ].join('\n')
    expect(plainAttributes(before)).toEqual(['aria-label="Send message"', 'title="Pick or install a model first"', 'placeholder="Search..."'])
    expect(plainText(before)).toEqual(['New Chat', 'Something went wrong', 'Retry'])
  })

  for (const rel of FILES) {
    test(`${rel}: title, aria-label and placeholder come from en.ts`, () => {
      expect(plainAttributes(read(rel))).toEqual([])
    })

    test(`${rel}: no English text between tags`, () => {
      expect(plainText(read(rel))).toEqual([])
    })
  }
})
