/** Which files a chat changed, and what became of them. */
import { describe, expect, it } from 'vitest'
import { changedFiles, compareFile } from '../session-changes'
import { absoluteIn, dirName, sameFile, samePath } from '../folder'
import { en } from '../../../i18n/en'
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
    expect(compareFile(file({ kind: 'unkept', why: 'binary' }), text('x'))).toMatchObject({ state: 'unkept', why: 'panel.whyBinary' })
    expect(en['panel.whyBinary']).toContain('Not a text file')
  })
})

describe('paths', () => {
  it('a tool call and the backend name the same file', () => {
    expect(samePath('./src/a.ts', '/r/src/a.ts')).toBe(true)
    expect(samePath('src\\a.ts', 'C:\\r\\src\\a.ts')).toBe(true)
    expect(samePath('a.ts', '/r/src/aa.ts')).toBe(false)
  })
  it('one of the folder is not the one of the same name further down', () => {
    const shop = { path: '/r/shop/' }
    expect(sameFile(shop, 'index.html', '/r/shop/index.html')).toBe(true)
    expect(sameFile(shop, './index.html', '/r/shop/public/index.html')).toBe(false)
    expect(sameFile(shop, 'public/index.html', '/r/shop/public/index.html')).toBe(true)
    expect(sameFile(shop, '/r/shop-2/index.html', '/r/shop/index.html')).toBe(false)
    expect(sameFile({ path: 'C:\\r\\shop' }, 'src/a.ts', 'C:\\r\\shop\\src\\a.ts')).toBe(true)
    // The sandbox of a chat has no path of its own here, only its name.
    const sandbox = { path: '', sandboxChat: 'chat-1' }
    expect(sameFile(sandbox, 'a.md', '/Users/me/agent-workspace/chat-1/a.md')).toBe(true)
    expect(sameFile(sandbox, 'a.md', '/Users/me/agent-workspace/chat-1/docs/a.md')).toBe(false)
  })
  it('a relative path stands under the folder, in its own spelling', () => {
    expect(absoluteIn('/r/', './src/a.ts')).toBe('/r/src/a.ts')
    expect(absoluteIn('C:\\r', 'a.ts')).toBe('C:\\r\\a.ts')
    expect(absoluteIn('/r', '/x/a.ts')).toBe('/x/a.ts')
    expect(absoluteIn('', 'a.ts')).toBe('a.ts')
  })
  it('the folder of a file is said from the folder of the chat', () => {
    expect(dirName('/r/shop/src/a.ts', { path: '/r/shop' })).toBe('src')
    expect(dirName('/r/shop/a.ts', { path: '/r/shop' })).toBe('')
    expect(dirName('C:\\r\\shop\\src\\ui\\a.ts', { path: 'C:\\r\\shop' })).toBe('src/ui')
    expect(dirName('/Users/me/agent-workspace/chat-1/docs/a.md', { path: '', sandboxChat: 'chat-1' })).toBe('docs')
    // Outside of it the last two say enough.
    expect(dirName('/etc/some/deep/place/a.conf', { path: '/r/shop' })).toBe('deep/place')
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
  it('a document that waits, or got a no, is not on the disk and not a result', () => {
    const wrote = message([call('1', 'file_write', { path: 'docs/note.md' }, 'Staged for review: docs/note.md. The user will apply or reject the change before it lands on disk.')])
    const applied = (path: string) => ({ id: 's', role: 'system', content: `Applied staged change: ${path}`, timestamp: 2 }) as unknown as Message
    expect(resultsOf([wrote])).toEqual([])
    expect(resultsOf([wrote, applied('docs/other.md')])).toEqual([])
    expect(resultsOf([wrote, applied('docs/note.md')]).map((r) => r.name)).toEqual(['note.md'])
    expect(resultsOf([wrote, applied('docs/note.md (1 of 2 parts, 1 rejected)')]).map((r) => r.name)).toEqual(['note.md'])
    expect(resultsOf([message([call('1', 'file_write', { path: 'note.md' }, 'The user declined this change. note.md was not written.')])])).toEqual([])
  })
  it('hidden messages hold no results', () => {
    expect(resultsOf([message([call('1', 'file_write', { path: 'note.md' })], { hidden: true })])).toEqual([])
  })
})
