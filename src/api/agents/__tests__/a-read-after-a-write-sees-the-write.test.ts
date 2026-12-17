/**
 * A read the model wrote after a write in the same round sees that write
 * (3.1.9, found while driving #314 with a real model).
 *
 * Qwen3-4B on llama.cpp, Agent in the chat, asked to write index.html,
 * style.css and game.js and then list the folder: it sent all four calls in
 * one round. file_list has no side-effect key, so it ran at once, next to the
 * three writes, and listed an empty folder. The model read "the folder is
 * empty", announced another try and the run ended there. In the order the
 * model wrote them, the list comes last and has to see all three files.
 *
 * Run: npx vitest run src/api/agents/__tests__/a-read-after-a-write-sees-the-write.test.ts
 */
import { describe, it, expect } from 'vitest'
import { executeParallel, APPROVE_ALL, type ExecutorRuntime, type ExecutionRequest } from '../tool-executor'
import type { ToolArgs } from '../../mcp/types'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** A tiny workspace: writes take a while, reads answer from what is on disk now. */
function workspace(log: string[]) {
  const files = new Map<string, string>()
  const runtime: ExecutorRuntime = {
    getTool: (name: string) => ({ name }),
    awaitApproval: APPROVE_ALL,
    execute: async (name: string, args: ToolArgs) => {
      const path = String(args.path ?? '')
      log.push(`start:${name}:${path}`)
      let out = ''
      if (name === 'file_write' || name === 'file_edit') {
        await sleep(25)
        files.set(path, String(args.content ?? 'edited'))
        out = `File saved: ${path}`
      } else if (name === 'file_list') {
        await sleep(5)
        out = [...files.keys()].sort().join('\n')
      } else if (name === 'file_read') {
        await sleep(15)
        out = files.get(path) ?? 'not found'
      } else if (name === 'file_search') {
        await sleep(5)
        out = [...files.keys()].filter((p) => (files.get(p) ?? '').includes(String(args.pattern ?? ''))).join('\n')
      }
      log.push(`end:${name}:${path}`)
      return out
    },
  }
  return { files, runtime }
}

const req = (id: string, toolName: string, args: ToolArgs): ExecutionRequest => ({ id, toolName, args })

describe('a read after a write in one round', () => {
  it('the #314 round: three writes and then a list, the list sees all three files', async () => {
    const log: string[] = []
    const { runtime } = workspace(log)
    const out = await executeParallel(
      [
        req('1', 'file_write', { path: 'index.html', content: '<html>' }),
        req('2', 'file_write', { path: 'style.css', content: 'body{}' }),
        req('3', 'file_write', { path: 'game.js', content: 'let x' }),
        req('4', 'file_list', { path: '.' }),
      ],
      runtime,
    )
    expect(out[3].result).toBe('game.js\nindex.html\nstyle.css')
  })

  it('a file_read after the write of that file reads the new bytes', async () => {
    const log: string[] = []
    const { files, runtime } = workspace(log)
    files.set('a.txt', 'old')
    const out = await executeParallel(
      [req('1', 'file_write', { path: 'a.txt', content: 'new' }), req('2', 'file_read', { path: 'a.txt' })],
      runtime,
    )
    expect(out[1].result).toBe('new')
  })

  it('a file_search after a write finds the written text', async () => {
    const log: string[] = []
    const { runtime } = workspace(log)
    const out = await executeParallel(
      [req('1', 'file_write', { path: 'b.js', content: 'function drop()' }), req('2', 'file_search', { pattern: 'drop' })],
      runtime,
    )
    expect(out[1].result).toBe('b.js')
  })

  it('a read BEFORE a write in the round reads the old bytes, as the model wrote it', async () => {
    const log: string[] = []
    const { files, runtime } = workspace(log)
    files.set('a.txt', 'old')
    const out = await executeParallel(
      [req('1', 'file_read', { path: 'a.txt' }), req('2', 'file_edit', { path: 'a.txt' })],
      runtime,
    )
    expect(out[0].result).toBe('old')
    expect(log.indexOf('end:file_read:a.txt')).toBeLessThan(log.indexOf('start:file_edit:a.txt'))
  })

  it('control: reads with no write between them still run side by side', async () => {
    const log: string[] = []
    const { runtime } = workspace(log)
    await executeParallel(
      [req('1', 'file_read', { path: 'a' }), req('2', 'file_read', { path: 'b' }), req('3', 'file_list', { path: '.' })],
      runtime,
    )
    // All three start before the first one ends.
    expect(log.slice(0, 3).every((e) => e.startsWith('start:'))).toBe(true)
  })

  it('control: writes of different files still run side by side', async () => {
    const log: string[] = []
    const { runtime } = workspace(log)
    await executeParallel(
      [req('1', 'file_write', { path: 'a', content: '1' }), req('2', 'file_write', { path: 'b', content: '2' })],
      runtime,
    )
    expect(log.slice(0, 2)).toEqual(['start:file_write:a', 'start:file_write:b'])
  })

  it('control: a write of the same file still waits for the one before', async () => {
    const log: string[] = []
    const { runtime } = workspace(log)
    await executeParallel(
      [req('1', 'file_write', { path: 'a', content: '1' }), req('2', 'file_edit', { path: 'a' })],
      runtime,
    )
    expect(log).toEqual(['start:file_write:a', 'end:file_write:a', 'start:file_edit:a', 'end:file_edit:a'])
  })

  it('a read that waits for a write that fails still runs', async () => {
    const log: string[] = []
    const runtime: ExecutorRuntime = {
      getTool: (name: string) => ({ name }),
      awaitApproval: APPROVE_ALL,
      execute: async (name: string) => {
        log.push(name)
        if (name === 'file_write') throw new Error('disk full')
        return 'listed'
      },
    }
    const out = await executeParallel(
      [req('1', 'file_write', { path: 'a', content: '1' }), req('2', 'file_list', { path: '.' })],
      runtime,
    )
    expect(out[0].status).toBe('failed')
    expect(out[1].status).toBe('completed')
    expect(log).toEqual(['file_write', 'file_list'])
  })
})
