/**
 * A cached read is stale when a write was still running while it read
 * (3.1.9, found while driving #314 with a real model).
 *
 * Qwen3-4B on llama.cpp, v3.1.8: round 1 wrote summary.md, index.html and
 * style.css and listed the folder, all in one round. The list and the writes
 * started in the same millisecond. Round 2 listed the folder again with the
 * same arguments, and the cache answered with the first list: notes.txt
 * alone, although the three files were on disk. Only a write that started
 * AFTER the cached read threw the copy away; one that started with it, or
 * before it and finished after, did not.
 *
 * Run: npx vitest run src/api/agents/__tests__/a-write-still-running-spoils-the-cached-read.test.ts
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { makeInTurnCacheLookup } from '../in-turn-cache'
import { useToolAuditStore } from '../../../stores/toolAuditStore'
import { stableArgsHash } from '../block-helpers'
import type { ToolArgs } from '../../mcp/types'

const lookupFor = (toolName: string, args: ToolArgs) =>
  makeInTurnCacheLookup({ convId: 'c1', turnStartMs: 500 })({ id: 'again', toolName, args }, stableArgsHash(args))

function record(toolName: string, args: ToolArgs, startedAt: number, completedAt: number | null, result = 'ok') {
  const s = useToolAuditStore.getState()
  const id = s.record({ convId: 'c1', toolCallId: `${toolName}-${startedAt}`, toolName, args, startedAt })
  if (completedAt !== null) s.complete(id, { status: 'completed', completedAt, resultPreview: result })
}

describe('a write that ran next to a read spoils the copy of that read', () => {
  beforeEach(() => useToolAuditStore.getState().clearAll())

  it('the drive: list and writes started in the same millisecond, the second list reads the disk again', () => {
    const list = { path: '.' }
    record('file_list', list, 1000, 1004, 'notes.txt')
    record('file_write', { path: 'summary.md', content: 'x' }, 1000, 1006)
    record('file_write', { path: 'index.html', content: 'x' }, 1000, 1007)
    expect(lookupFor('file_list', list)).toBeUndefined()
  })

  it('a write that started before the read and ended after it', () => {
    const read = { path: 'a.txt' }
    record('file_write', { path: 'a.txt', content: 'new' }, 990, 1010)
    record('file_read', read, 1000, 1003, 'old')
    expect(lookupFor('file_read', read)).toBeUndefined()
  })

  it('a write that is still running', () => {
    const read = { path: 'a.txt' }
    record('file_edit', { path: 'a.txt', old_string: 'a', new_string: 'b' }, 990, null)
    record('file_read', read, 1000, 1003, 'old')
    expect(lookupFor('file_read', read)).toBeUndefined()
  })

  it('control: a write that was done before the read began leaves the copy good', () => {
    const read = { path: 'a.txt' }
    record('file_write', { path: 'a.txt', content: 'new' }, 900, 950)
    record('file_read', read, 1000, 1003, 'new')
    expect(lookupFor('file_read', read)).toBe('new')
  })
})
