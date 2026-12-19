import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Vite 8.4 refuses a second dev server of the same project and mode
// ("Found another Vite dev process for this project"). The e2e run starts the
// desktop and the phone interface side by side, and a test server may run
// next to a developer's own one, so every server a Playwright config starts
// on its own port passes --bypass-lock (3.1.9: all four e2e shards stopped at
// the web server). The phone dev script runs next to `npm run dev` the same way.
const root = join(__dirname, '..', '..', '..')
const read = (f: string) => readFileSync(join(root, f), 'utf8')

describe('test servers next to each other', () => {
  for (const config of ['playwright.config.ts', 'playwright.settings-live.config.ts', 'playwright.agent-live.config.ts', 'playwright.stack.config.ts']) {
    it(`${config}: every own-port vite server bypasses the lock`, () => {
      const commands = read(config).match(/`npx vite [^`]*`/g) ?? []
      expect(commands.length).toBeGreaterThan(0)
      for (const c of commands) expect(c).toContain('--bypass-lock')
    })
  }

  it('the phone dev script runs next to the desktop one', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts['dev:mobile']).toContain('--bypass-lock')
  })
})
