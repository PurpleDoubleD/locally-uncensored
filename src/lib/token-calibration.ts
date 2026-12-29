/**
 * The run's own count, held against the model's (CA, 14.11.2026).
 *
 * The agent loops size every step with an estimate (characters per token,
 * lib/token-estimate.ts). The context meter shows what the model reported,
 * when it reports. On code, logs and JSON the estimate reads low; a local
 * tokenizer can count a fifth more. David saw a local 27B in Agent mode at
 * about 31K of a 32K window with no compaction and no answer: the loop had
 * built against 80 % of the window by its own count (about 26K), so it never
 * saw a reason to compact, and the model, given about 1K for its answer, spent
 * that thinking.
 *
 * So after every step the loop holds the estimate it sent against the real
 * prompt count the backend reported, and divides its budgets by the ratio for
 * the steps after: the trigger, the trim and the last check then measure in the
 * model's own tokens. Upward only unless asked otherwise (readsHighToo), and at
 * most double (a count from a backend that reports something else entirely
 * must not starve the run).
 */
export const MAX_CALIBRATION = 2

/**
 * How far below one the ratio may go (A186). On plain words, many numbers or
 * CJK the estimate reads HIGH, up to 1.4 times the model's count (Windows run
 * d307-k). That was called safe, but the history was then trimmed and
 * summarised at two thirds of the window the person set.
 */
export const MIN_CALIBRATION = 0.7

/** A ratio below this is not a tokenizer. It is a server that reports only
 *  the part of the prompt it had not cached, and says nothing. */
const IMPLAUSIBLE_BELOW = 0.6

/**
 * Real tokens per estimated token of a plain chat, for an estimate that reads
 * high: MIN_CALIBRATION to 1. Never above 1: an estimate that reads low is
 * caught by the threshold, which counts what the model reported.
 */
export function chatEstimateFactor(real: number | undefined | null, estimated: number): number {
  if (!(typeof real === 'number' && real > 0 && estimated > 0)) return 1
  const ratio = real / estimated
  return ratio < IMPLAUSIBLE_BELOW ? 1 : Math.min(1, Math.max(MIN_CALIBRATION, ratio))
}

export interface CalibrationOptions {
  /** Also correct an estimate that reads high. For a local model only: on a
   *  billed one a larger budget would be a larger bill. */
  readsHighToo?: boolean
  /** The ratio the run before measured on the same model. */
  start?: number
}

export class TokenCalibration {
  private ratio = 1
  private readonly readsHighToo: boolean

  constructor(opts: CalibrationOptions = {}) {
    this.readsHighToo = opts.readsHighToo === true
    if (this.readsHighToo && typeof opts.start === 'number' && opts.start > 0) {
      this.ratio = Math.min(MAX_CALIBRATION, Math.max(MIN_CALIBRATION, opts.start))
    }
  }

  /** One step: what the loop estimated it sent, and what the backend counted. */
  observe(estimated: number, real: number | undefined | null): void {
    if (!(typeof real === 'number' && real > 0 && estimated > 0)) return
    const low = this.readsHighToo ? chatEstimateFactor(real, estimated) : 1
    this.ratio = Math.min(MAX_CALIBRATION, Math.max(low, real / estimated))
  }

  /** Real tokens per estimated token, 1 until a step reported. */
  get factor(): number {
    return this.ratio
  }

  /** A budget in real tokens, as the estimate has to read it. */
  budget(tokens: number): number {
    return tokens > 0 ? Math.max(1, Math.floor(tokens / this.ratio)) : tokens
  }
}
