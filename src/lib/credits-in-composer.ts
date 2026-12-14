// What the prompt window says about the cloud credits left (3.1.7).
//
// David, 12.12.2026: "wir haben mal gesagt das wir im prompt fenster bei chat
// agent und code auch in cloud den nutzungskontingent anzeigen damit leute
// wissen wieviel sie noch haben". The sum is the one of the tray and of
// Settings (lib/credits-left), here only shortened to fit the strip under the
// transcript: "1.2M", the full line in the tooltip.
//
// Pure, so the desktop strip and the phone composer decide the same way and
// the rules are testable without a DOM.

import { getProviderIdFromModel } from '../api/providers/model-name'
import type { CreditRates } from '../api/providers/types'
import type { CloudQuota } from './render/cloud-jobs'
import { creditsLeft, creditsLeftLine } from './credits-left'

export type ComposerCreditsTone = 'normal' | 'low' | 'empty'

export interface ComposerCredits {
  tone: ComposerCreditsTone
  /** What the strip shows: "1.2M", or the empty sentence. */
  short: string
  /** The tooltip and the accessible name: the full line of lib/credits-left plus why it is red. */
  line: string
  total: number
}

/** Below this share of the monthly pool, with no top-up behind it, the figure turns red. */
export const LOW_SHARE = 0.1

/** What the strip says when nothing is left. */
export const CREDITS_EMPTY_SHORT = 'Out of credits'

/** Output a next request is assumed to write, for the cost guess below. */
export const ASSUMED_OUTPUT_TOKENS = 1024

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

/** "1.2M", "940", "12.5K". Fixed language, as formatCount (lib/formatters). */
export function compactCredits(n: number): string {
  const whole = Math.max(0, Math.floor(Number(n) || 0))
  return compact.format(whole)
}

/**
 * Does the prompt window show the credits at all? Only for LU Cloud: a cloud
 * model picked, or the Cloud switch on with no other provider picked. Never
 * for a local model, never for an own provider with its own key, never
 * signed out, and never before the quota is known (no empty place either).
 */
export function composerCreditsShown(input: {
  signedIn: boolean
  quota: CloudQuota | null | undefined
  activeModel: string | null | undefined
  appMode: 'local' | 'cloud' | string | undefined
}): boolean {
  if (!input.signedIn || !input.quota) return false
  const model = input.activeModel || ''
  if (model) return getProviderIdFromModel(model) === 'lu-cloud'
  return input.appMode === 'cloud'
}

/**
 * What the next request on this model is likely to cost, in credits: the
 * context it sends again plus an ordinary answer, at the model's declared
 * rates. 0 where the price is unknown, so an unknown price never turns the
 * figure red on its own.
 */
export function nextRequestCredits(rates: CreditRates | null | undefined, contextTokens: number): number {
  if (!rates) return 0
  const input = Math.max(0, Number(contextTokens) || 0)
  return (input * rates.inputPerMillion + ASSUMED_OUTPUT_TOKENS * rates.outputPerMillion) / 1_000_000
}

export function composerCredits(
  quota: Pick<CloudQuota, 'remaining' | 'topup' | 'limits'>,
  opts: { nextCost?: number } = {},
): ComposerCredits {
  const left = creditsLeft(quota)
  const full = creditsLeftLine(left)
  if (left.total <= 0) {
    return {
      tone: 'empty',
      short: CREDITS_EMPTY_SHORT,
      line: 'No credits left. Click to see plans and top-up packs on lu-labs.ai.',
      total: 0,
    }
  }
  const pool = Math.max(0, Number(quota.limits?.credits) || 0)
  const nextCost = Math.max(0, Number(opts.nextCost) || 0)
  const lowPool = left.topup <= 0 && pool > 0 && left.total < pool * LOW_SHARE
  const lowForNext = nextCost > 0 && left.total < nextCost
  const tone: ComposerCreditsTone = lowPool || lowForNext ? 'low' : 'normal'
  const why = lowForNext
    ? ' Likely not enough for the next request.'
    : lowPool
      ? ' Less than 10 % of this period is left.'
      : ''
  return { tone, short: compactCredits(left.total), line: `${full}.${why} Click for your account.`, total: left.total }
}
