/** Which files a chat changed, and what became of them. */
import { describe, expect, it } from 'vitest'
import { changedFiles, compareFile } from '../session-changes'
import { samePath } from '../ChangesView'
import { absoluteIn } from '../FilesView'
import { resultsOf } from '../results'
import type { Checkpoint } from '../../../lib/agent-core/checkpoints'
import type { Message } from '../../../types/chat'

const text = (content: string) => ({ kind: 'text' as const, content })
const at = (path: string) => ({ path, workingDirectory: '/r' })

describe('files changed in a chat', () => {
  it('keeps the state before the FIRST write over all turns, last written first', () => {
    const turns = [
      { at: 1, files: { a: { target: at('a.ts'), before: text('one') }, b: { target: at('b.ts'), before: { kind: 'missing' } } } },
      { at: 2, files: { a: { target: at('a.ts'), before: text('two') } } },
    ] as unknown as Checkpoint[]
    expect(changedFiles(turns).map((f) => [f.key, f.before, f.at])).toEqual([['a', text('one'), 2], ['b', { kind: 'missing' }, 1]])
  })

  const file = (before: Parameters<typeof compareFile>[1]) => ({ key: 'a', target: at('a.ts'), before, at: 1 })
  it.each([
    ['new', { kind: 'missing' }, text('x\n'), 'new', 1, 0],
    ['changed', text('x\ny\n'), text('x\nz\n'), 'changed', 1, 1],
    ['deleted', text('x\n'), { kind: 'missing' }, 'deleted', 0, 1],
  ] as const)('%s', (_n, before, now, state, added, removed) => {
    expect(compareFile(file(before), now)).toMatchObject({ state, added, removed })
  })
  it('a file that is back to what it was is not a change', () => {
    expect(compareFile(file(text('x')), text('x'))).toBeNull()
    expect(compareFile(file({ kind: 'missing' }), { kind: 'missing' })).toBeNull()
  })
  it('an empty new file is one', () => {
    expect(compareFile(file({ kind: 'missing' }), text(''))).toMatchObject({ state: 'new', added: 0 })
  })
  it('says why there is no comparison', () => {
    expect(compareFile(file({ kind: 'unkept', why: 'binary' }), text('x'))).toMatchObject({ state: 'unkept', why: expect.stringContaining('Not a text file') })
  })
})

describe('paths', () => {
  it('a tool call and the backend name the same file', () => {
    expect(samePath('./src/a.ts', '/r/src/a.ts')).toBe(true)
    expect(samePath('src\\a.ts', 'C:\\r\\src\\a.ts')).toBe(true)
    expect(samePath('a.ts', '/r/src/aa.ts')).toBe(false)
  })
  it('a relative path stands under the folder, in its own spelling', () => {
    expect(absoluteIn('/r/', './src/a.ts')).toBe('/r/src/a.ts')
    expect(absoluteIn('C:\\r', 'a.ts')).toBe('C:\\r\\a.ts')
    expect(absoluteIn('/r', '/x/a.ts')).toBe('/x/a.ts')
    expect(absoluteIn('', 'a.ts')).toBe('a.ts')
  })
})

describe('results of a chat', () => {
  const call = (id: string, toolName: string, args: object, result = '', status = 'completed', timestamp = 1) => ({ id, toolName, args, result, status, timestamp })
  const message = (calls: object[], rest: object = {}) => ({ id: 'm', role: 'assistant', content: '', timestamp: 1, agentBlocks: [{ id: 'b', phase: 'acting', content: '', toolCalls: calls }], ...rest }) as unknown as Message

  it('collects documents, not source code or project notes, each once', () => {
    const got = resultsOf([message([
      call('1', 'file_write', { path: 'docs/note.md' }, '', 'completed', 1),
      call('2', 'file_write', { path: 'src/a.ts' }),
      call('3', 'file_write', { path: 'README.md' }),
      call('4', 'file_write', { path: 'docs/note.md' }, '', 'completed', 5),
      call('5', 'file_write', { path: 'no.md' }, '', 'failed'),
    ])])
    expect(got).toEqual([{ id: 'file:docs/note.md', name: 'note.md', at: 5, kind: 'file', path: 'docs/note.md' }])
  })
  it('in plain chat the file is the artifact, not a path that never existed', () => {
    const got = resultsOf([message([call('1', 'file_write', { path: 'note.md' })], { artifacts: [{ id: 'x', name: 'note.md', content: '# Hi', mime: 'text/markdown' }] })])
    expect(got.map((r) => r.kind)).toEqual(['text'])
  })
  it('hidden messages hold no results', () => {
    expect(resultsOf([message([call('1', 'file_write', { path: 'note.md' })], { hidden: true })])).toEqual([])
  })
})
