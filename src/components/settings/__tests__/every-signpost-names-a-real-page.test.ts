/**
 * Texts all over the app send the user into the settings ("Settings, Storage",
 * "Settings → Agent → Limits"). The pages were renamed once (3.1.9) and every
 * such text had to follow; this reads the shipped sources, TypeScript and
 * Rust, and holds each first name after "Settings" against the real groups,
 * pages and sections.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { en } from '../../../i18n/en'
import { PAGE_LABEL_KEYS, SECTION_LABEL_KEYS, SETTINGS_GROUPS } from '../settings-nav'

const repo = resolve(__dirname, '../../../..')
const NAMES = [
  ...SETTINGS_GROUPS.map((g) => en[g.label]),
  ...Object.values(PAGE_LABEL_KEYS).map((k) => en[k]),
  ...Object.keys(SECTION_LABEL_KEYS),
]

/** Texts about other apps, the phone app and what older versions were like. */
const SKIP = /release-notes|\/mobile\/|howto\.ts|\/dev\//

/** Settings of Windows, of ChatGPT, of LM Studio, and of the phone app. */
const FOREIGN = /^(System → About|Advanced → Virtual memory|Data controls|Runtime|Apps, Installed apps|Account\b)/

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (['__tests__', 'node_modules', 'target'].includes(e)) continue
    const p = join(dir, e)
    if (statSync(p).isDirectory()) files(p, out)
    else if (/\.(tsx?|rs)$/.test(e) && !SKIP.test(p)) out.push(p)
  }
  return out
}

/** What follows "Settings" behind a separator, in lines that are not comments. */
export function signposts(src: string): string[] {
  return src.split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*|\{\/\*|import )/.test(l))
    .flatMap((l) => [...l.replace(/&gt;/g, '>').replace(/&amp;/g, '&').matchAll(/(?<!System |Mac |Windows |phone's )\bSettings(?:,| >| →) ([A-Z][^.\n]{2,40})/g)].map((m) => m[1]))
}

describe('signposts into the settings', () => {
  const all = [...files(join(repo, 'src')), ...files(join(repo, 'src-tauri/src'))]
    .flatMap((f) => signposts(readFileSync(f, 'utf8')).filter((s) => !FOREIGN.test(s)).map((s) => ({ f: f.slice(repo.length + 1), s })))

  it('every one starts with a group, page or section that exists', () => {
    expect(all.length).toBeGreaterThan(40)
    expect(all.filter(({ s }) => !NAMES.some((n) => s.startsWith(n))).map(({ f, s }) => `${f}: Settings, ${s}`)).toEqual([])
  })

  it('NEGATIVE CONTROL: the old tab names would be found', () => {
    expect(signposts("'Look in Settings, AI Backends, Storage.'")).toEqual(['AI Backends, Storage'])
    expect(NAMES.some((n) => 'AI Backends, Storage'.startsWith(n))).toBe(false)
    expect(NAMES.some((n) => 'Voice & Remote'.startsWith(n) && n !== 'Voice')).toBe(false)
  })
})
