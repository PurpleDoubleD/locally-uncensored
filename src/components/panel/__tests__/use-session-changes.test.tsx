// @vitest-environment jsdom
/**
 * The list of changes while a run writes: it is always on the overview, so it
 * reads the disk in calm steps, compares only what is different, and an answer
 * that comes late never stands over a newer one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

const disk = vi.hoisted(() => ({ text: {} as Record<string, string>, reads: [] as string[], slow: null as null | Promise<void> }))
vi.mock('../../../lib/agent-core/checkpoints', async (orig) => ({
  ...(await orig<object>()),
  readBefore: async ({ path }: { path: string }) => {
    disk.reads.push(path)
    const content = disk.text[path]
    if (disk.slow) await disk.slow
    return { kind: 'text', content }
  },
}))

import { useSessionChanges } from '../session-changes'
import { useCheckpointStore } from '../../../lib/agent-core/checkpoints'
import { useCodexStore } from '../../../stores/codexStore'

const kept = (paths: string[]) => [{ messageId: 'm', at: 1, files: Object.fromEntries(paths.map((p) => [p, { target: { path: p }, before: { kind: 'text', content: 'old\n' } }])) }]
const bump = () => act(() => useCodexStore.getState().bumpFileTreeVersion())
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  disk.text = { a: 'new\n', b: 'old\n' }
  disk.reads = []
  disk.slow = null
  useCheckpointStore.setState({ byConv: { c1: kept(['a', 'b']), c2: kept(['b']) } } as never)
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('what the agent changed, while it works', () => {
  it('shows the files that differ', async () => {
    const { result } = renderHook(() => useSessionChanges('c1'))
    expect(result.current).toEqual({ changes: [], loading: true })
    await pass(1)
    expect(result.current.changes.map((c) => c.path)).toEqual(['a'])
    expect(result.current.loading).toBe(false)
  })

  it('ten writes in a moment are one more look, not ten', async () => {
    renderHook(() => useSessionChanges('c1'))
    await pass(1)
    expect(disk.reads).toHaveLength(2)
    for (let i = 0; i < 10; i++) { bump(); await pass(20) }
    await pass(500)
    expect(disk.reads).toHaveLength(4)
  })

  it('goes on showing while the writes do not stop', async () => {
    const { result } = renderHook(() => useSessionChanges('c1'))
    await pass(1)
    for (let i = 0; i < 30; i++) { disk.text.b = `line ${i}\n`; bump(); await pass(50) }
    expect(result.current.changes.map((c) => c.path).sort()).toEqual(['a', 'b'])
  })

  it('a file that reads as before keeps its comparison', async () => {
    const { result } = renderHook(() => useSessionChanges('c1'))
    await pass(1)
    const before = result.current.changes[0]
    disk.text.b = 'other\n'
    bump()
    await pass(500)
    expect(result.current.changes).toHaveLength(2)
    expect(result.current.changes.find((c) => c.path === 'a')).toBe(before)
  })

  it('a slow answer of one chat never stands in another', async () => {
    let free = () => {}
    disk.slow = new Promise<void>((done) => { free = done })
    const { result, rerender } = renderHook(({ id }) => useSessionChanges(id), { initialProps: { id: 'c1' } })
    await pass(1)
    disk.slow = null
    rerender({ id: 'c2' })
    await pass(1)
    expect(result.current).toEqual({ changes: [], loading: false })
    free()
    await pass(1)
    expect(result.current.changes).toEqual([])
  })
})
