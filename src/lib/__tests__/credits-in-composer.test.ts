/**
 * The credits figure of the prompt window (3.1.7): when it shows, what it
 * says, when it turns red.
 *
 * Run: npx vitest run src/lib/__tests__/credits-in-composer.test.ts
 */
import { describe, expect, it } from 'vitest'
import type { CloudQuota } from '../render/cloud-jobs'
import {
  CREDITS_EMPTY_SHORT,
  compactCredits,
  composerCredits,
  composerCreditsShown,
  nextRequestCredits,
} from '../credits-in-composer'

const quota = (remaining: number, topup = 0, limit = 2_000_000): CloudQuota => ({
  tier: 'hosted-pro',
  period: '2026-12',
  limits: { credits: limit },
  costs: { image: 10, video: 100 },
  used: { credits_used: limit - remaining },
  remaining: { credits: remaining },
  topup: { credits: topup },
})

const base = { signedIn: true, quota: quota(1_200_000), appMode: 'cloud' }

describe('when the figure shows', () => {
  it('for an LU Cloud model, in Cloud mode and in Local mode alike', () => {
    expect(composerCreditsShown({ ...base, activeModel: 'lu-cloud::kimi-k3' })).toBe(true)
    expect(composerCreditsShown({ ...base, appMode: 'local', activeModel: 'lu-cloud::kimi-k3' })).toBe(true)
  })

  it('with the Cloud switch on and no model picked yet', () => {
    expect(composerCreditsShown({ ...base, activeModel: null })).toBe(true)
  })

  it('never for a local model', () => {
    expect(composerCreditsShown({ ...base, appMode: 'local', activeModel: 'llama3.2:3b' })).toBe(false)
    expect(composerCreditsShown({ ...base, appMode: 'local', activeModel: null })).toBe(false)
  })

  it('never for an own provider with its own key', () => {
    expect(composerCreditsShown({ ...base, activeModel: 'openai::gpt-5' })).toBe(false)
    expect(composerCreditsShown({ ...base, activeModel: 'anthropic::claude-x' })).toBe(false)
    expect(composerCreditsShown({ ...base, activeModel: 'openai:x::vendor/model' })).toBe(false)
  })

  it('never signed out, and never before the quota is known', () => {
    expect(composerCreditsShown({ ...base, signedIn: false, activeModel: 'lu-cloud::kimi-k3' })).toBe(false)
    expect(composerCreditsShown({ ...base, quota: null, activeModel: 'lu-cloud::kimi-k3' })).toBe(false)
  })
})

describe('what it says', () => {
  it('a short figure, the full line of the tray and Settings in the tooltip', () => {
    const c = composerCredits(quota(900_000, 300_000))
    expect(c.tone).toBe('normal')
    expect(c.short).toBe('1.2M')
    expect(c.line).toContain('1,200,000 credits left (incl. 300,000 top-up)')
  })

  it('compact numbers in fixed English notation', () => {
    expect(compactCredits(940)).toBe('940')
    expect(compactCredits(12_480)).toBe('12.5K')
    expect(compactCredits(1_240_000)).toBe('1.2M')
    expect(compactCredits(-5)).toBe('0')
  })

  it('red below 10 % of the pool with no top-up behind it', () => {
    expect(composerCredits(quota(150_000)).tone).toBe('low')
    expect(composerCredits(quota(150_000)).line).toMatch(/Less than 10 %/)
    expect(composerCredits(quota(250_000)).tone).toBe('normal')
  })

  it('a top-up keeps it quiet, the pool share alone is no warning then', () => {
    expect(composerCredits(quota(10_000, 500_000)).tone).toBe('normal')
  })

  it('red when the next request likely costs more than is left', () => {
    const c = composerCredits(quota(500_000, 100_000), { nextCost: 700_000 })
    expect(c.tone).toBe('low')
    expect(c.line).toMatch(/not enough for the next request/)
  })

  it('says "Out of credits" in words when nothing is left', () => {
    const c = composerCredits(quota(0, 0))
    expect(c.tone).toBe('empty')
    expect(c.short).toBe(CREDITS_EMPTY_SHORT)
    expect(c.line).toMatch(/No credits left/)
  })
})

describe('the cost of the next request', () => {
  it('context plus an ordinary answer at the declared rates', () => {
    expect(nextRequestCredits({ inputPerMillion: 1_000_000, outputPerMillion: 2_000_000 }, 10_000)).toBe(10_000 + 2 * 1024)
  })

  it('is 0 without a declared price, so an unknown price never turns it red', () => {
    expect(nextRequestCredits(null, 50_000)).toBe(0)
  })
})
