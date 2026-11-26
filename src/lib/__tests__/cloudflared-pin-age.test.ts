import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
// @ts-expect-error plain node script without types
import { MAX_PIN_AGE_DAYS, PIN_FILE, pinAgeDays, pinIsStale, readCloudflaredPin } from '../../../scripts/check-pin-age.mjs'

// 314-PINS: cloudflared is one fixed release now. trycloudflare turns old
// clients away, so somebody has to notice when the pin gets old. The age
// rule is tested on fixed days; the real pin only warns here, because a test
// that turns red by the calendar would break master without a code change.
// The release runs `node scripts/check-pin-age.mjs --strict`.
describe('cloudflared pin age', () => {
  it('reads version and publish day from the Rust pin', () => {
    const pin = readCloudflaredPin(readFileSync(PIN_FILE, 'utf8'))
    expect(pin.version).toMatch(/^\d{4}\.\d{1,2}\.\d+$/)
    expect(pin.published).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    // cloudflared versions are year.month.patch.
    const [year, month] = pin.version.split('.')
    expect(pin.published.startsWith(`${year}-${month.padStart(2, '0')}-`)).toBe(true)
  })

  it('refuses a pin file that lost its two names', () => {
    expect(() => readCloudflaredPin('const X: &str = "1";')).toThrow(/CLOUDFLARED_VERSION/)
  })

  it('counts whole days and is stale only above the limit', () => {
    expect(MAX_PIN_AGE_DAYS).toBe(45)
    expect(pinAgeDays('2026-11-23', new Date('2026-11-26T12:00:00Z'))).toBe(3)
    expect(pinIsStale('2026-11-23', new Date('2027-01-07T00:00:00Z'))).toBe(false) // day 45
    expect(pinIsStale('2026-11-23', new Date('2027-01-08T00:00:00Z'))).toBe(true) // day 46
    expect(() => pinAgeDays('soon')).toThrow(/not a date/)
  })

  it('warns when the pin in this tree is older than the limit', () => {
    const { version, published } = readCloudflaredPin(readFileSync(PIN_FILE, 'utf8'))
    if (pinIsStale(published)) {
      console.warn(`cloudflared pin ${version} is ${pinAgeDays(published)} days old, move it (CONTRIBUTING.md, "Pins that move with a release")`)
    }
    expect(pinAgeDays(published)).toBeGreaterThanOrEqual(0)
  })
})
