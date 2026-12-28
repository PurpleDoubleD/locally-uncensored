/**
 * From the conversation into the right panel: what counts as a file in an
 * answer, and which addresses the preview takes.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { fileRef, jumpToFile, jumpToPreview } from '../panel-jump'
import { localServerUrl, serversIn } from '../local-server-url'
import { useSidePanelStore } from '../../stores/sidePanelStore'
import { useChatStore } from '../../stores/chatStore'

describe('a file in an answer', () => {
  it.each([
    ['src/app.ts', { path: 'src/app.ts' }],
    ['src/app.ts:42', { path: 'src/app.ts', line: 42 }],
    ['app.ts:7-12', { path: 'app.ts', line: 7 }],
    ['/Users/me/shop/src/app.ts:42:7', { path: '/Users/me/shop/src/app.ts', line: 42 }],
    ['C:\\shop\\src\\app.ts:3', { path: 'C:\\shop\\src\\app.ts', line: 3 }],
    ['./docs/read me.md', null],
    ['src/[id]/page.tsx', { path: 'src/[id]/page.tsx' }],
  ])('%s', (text, want) => expect(fileRef(text)).toEqual(want))

  it.each(['Node.js', 'package.json', 'npm run dev', 'https://a.b/c.html', '1.2/3.4', 'a.b.c()', 'localhost:5173'])('%s is no file', (text) => {
    expect(fileRef(text)).toBeNull()
  })
})

describe('jumping', () => {
  beforeEach(() => {
    useChatStore.setState({ activeConversationId: 'c1' })
    useSidePanelStore.setState({ mounted: null, view: {}, file: {}, preview: {} })
  })

  it('does nothing and says so while no panel is on screen', () => {
    expect(jumpToFile('a.ts')).toBe(false)
    expect(jumpToPreview({ kind: 'page', title: 'x', code: '<p>' })).toBe(false)
    expect(useSidePanelStore.getState()).toMatchObject({ view: {}, file: {}, preview: {} })
  })

  it('a plain chat has no files to open, but shows a page', () => {
    useSidePanelStore.setState({ mounted: { surface: 'chat', files: false, filled: false } })
    expect(jumpToFile('a.ts')).toBe(false)
    expect(jumpToPreview({ kind: 'page', title: 'x', code: '<p>' })).toBe(true)
    expect(useSidePanelStore.getState()).toMatchObject({ open: { chat: true }, view: { c1: 'preview' } })
  })
})

describe('an address on this computer', () => {
  it.each([
    ['5173', 'http://localhost:5173/'],
    ['localhost:3000/about?x=1', 'http://localhost:3000/about?x=1'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    ['http://0.0.0.0:8000/', 'http://localhost:8000/'],
  ])('%s', (typed, want) => expect(localServerUrl(typed)).toBe(want))

  it.each(['', 'example.com', 'https://localhost:3000', 'http://localhost.evil.com', 'http://127.0.0.1' + '@evil.com/', 'javascript:alert(1)', 'file:///etc/passwd', 'http://192.168.1.5:3000'])('refuses %s', (typed) => {
    expect(localServerUrl(typed)).toBeNull()
  })

  it('finds the servers a command announced, each once', () => {
    expect(serversIn('Local:   http://localhost:5173/\n\u001b[33mhttp://0.0.0.0:8000\u001b[0m.\nagain http://localhost:5173/ see https://vite.dev and Serving on http://[::]:9000/')).toEqual([
      'http://localhost:5173/', 'http://localhost:8000/', 'http://localhost:9000/',
    ])
  })
})
