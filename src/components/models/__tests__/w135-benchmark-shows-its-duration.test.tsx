// @vitest-environment jsdom
/**
 * W135 (GitHub Discussion 4, 22.12.2026): every run measured its own time
 * (`totalTime`, benchmark-run.ts), but no screen said how long a model's
 * benchmark took. The leaderboard row now carries it next to the tokens.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { getLatestBenchmarkDuration, getLeaderboard, useBenchmarkStore } from '../../../stores/benchmarkStore'
import type { BenchmarkResult } from '../../../lib/benchmark-prompts'
import { BenchmarkLeaderboard } from '../ModelBenchmark'

const run = (modelName: string, at: number, totalTime: number): BenchmarkResult => ({
  modelName, promptId: 'p' + at, tokensPerSec: 20, timeToFirstToken: 100, totalTime, totalTokens: 100, timestamp: at,
})

/** One click of five prompts of 25 s each, an hour after an older click. */
const results = {
  slow: [
    run('slow', 0, 4_000),
    run('slow', 4_000, 4_000),
    ...[1, 2, 3, 4, 5].map((i) => run('slow', 3_600_000 + i * 25_000, 25_000)),
  ],
}

afterEach(cleanup)

describe('the benchmark says how long it took', () => {
  it('sums the runs of the last click, also when each prompt takes longer than the old 10 s gap', () => {
    expect(getLatestBenchmarkDuration(results, 'slow')).toBe(125_000)
    expect(getLeaderboard(results)[0].lastDurationMs).toBe(125_000)
  })

  it('has nothing to say without runs or for runs from before the field', () => {
    expect(getLatestBenchmarkDuration({}, 'none')).toBeNull()
    const old = { m: [{ ...run('m', 0, 1), totalTime: undefined as unknown as number }] }
    expect(getLatestBenchmarkDuration(old, 'm')).toBeNull()
  })

  it('shows it in the model row next to the tokens', () => {
    useBenchmarkStore.setState({ results })
    render(createElement(BenchmarkLeaderboard))
    const cell = screen.getByTitle('How long the last benchmark of this model took, all prompts together')
    expect(cell.textContent).toBe('2m 05s')
  })
})
