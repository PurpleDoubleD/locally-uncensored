// @vitest-environment jsdom
/**
 * B9 (Linux check of 3.1.8, all systems): in the Explorer preview "Enable
 * scripts" did nothing. Two reasons, both seen on the Linux test machine:
 *  - the frame was not loaded again when the switch changed, and a changed
 *    sandbox only counts from the next load;
 *  - loaded again by hand, the console said "Refused to execute a script ...
 *    about:srcdoc": a srcdoc frame takes the app's own policy, which runs no
 *    inline script.
 *
 * Now the page with scripts on comes from the loopback preview server, like a
 * chat preview (B29): its own closed policy, network off, never same-origin.
 * With scripts off nothing is put up, and turning them off takes the page down.
 *
 * Run: npx vitest run src/components/chat/__tests__/explorer-scripts-run-b9.test.tsx
 */
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const tauri = vi.hoisted(() => ({ on: true, calls: [] as Array<{ cmd: string; args?: Record<string, unknown> }> }))
const PAGE = '<!doctype html><html><body><h1 id="t">x</h1><script>document.getElementById("t").textContent="ran"</script></body></html>'
vi.mock('../../../api/backend', async (orig) => ({
  ...(await orig<typeof import('../../../api/backend')>()),
  isTauri: () => tauri.on,
  backendCall: async (cmd: string, args?: Record<string, unknown>) => {
    tauri.calls.push({ cmd, args })
    if (cmd === 'fs_read') return { content: PAGE, encoding: 'utf8', bytes: PAGE.length }
    if (cmd === 'html_preview_put') {
      const id = String(tauri.calls.filter((c) => c.cmd === 'html_preview_put').length).padStart(32, 'a')
      return { id, url: `http://127.0.0.1:51234/${id}` }
    }
    return null
  },
}))

import { FilePreview } from '../FilePreview'

const node = { name: 'index.html', path: '/repo/index.html', type: 'file', size: PAGE.length } as never

beforeEach(() => { tauri.on = true; tauri.calls = [] })
afterEach(cleanup)

const frame = (c: HTMLElement) => c.querySelector('iframe') as HTMLIFrameElement | null
const calls = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd)

describe('B9: Enable scripts in the Explorer preview', () => {
  it('off: the page is only drawn, from srcdoc, with an empty sandbox, and nothing is put up', async () => {
    const { container } = render(<FilePreview node={node} root="/repo" onClose={() => {}} />)
    await waitFor(() => expect(frame(container)).not.toBeNull())
    expect(frame(container)!.getAttribute('sandbox')).toBe('')
    expect(frame(container)!.getAttribute('srcdoc')).toContain('<h1 id="t">x</h1>')
    expect(calls('html_preview_put')).toHaveLength(0)
  })

  it('on: a new frame loads the page from the loopback server with scripts, never same-origin', async () => {
    const { container } = render(<FilePreview node={node} root="/repo" onClose={() => {}} />)
    await waitFor(() => expect(frame(container)).not.toBeNull())
    const before = frame(container)
    fireEvent.click(screen.getByTestId('explorer-scripts-toggle'))
    await waitFor(() => expect(frame(container)?.getAttribute('src')).toMatch(/^http:\/\/127\.0\.0\.1:51234\//))
    const after = frame(container)!
    expect(after).not.toBe(before)
    expect(after.getAttribute('sandbox')).toBe('allow-scripts')
    expect(after.getAttribute('srcdoc')).toBeNull()
    // The page, network off, as the chat preview puts it up.
    expect(calls('html_preview_put')).toEqual([{ cmd: 'html_preview_put', args: { doc: PAGE, allowNetwork: false } }])
  })

  it('off again: the page is taken down and the frame draws without scripts', async () => {
    const { container } = render(<FilePreview node={node} root="/repo" onClose={() => {}} />)
    await waitFor(() => expect(frame(container)).not.toBeNull())
    fireEvent.click(screen.getByTestId('explorer-scripts-toggle'))
    await waitFor(() => expect(frame(container)?.getAttribute('src')).toBeTruthy())
    fireEvent.click(screen.getByTestId('explorer-scripts-toggle'))
    await waitFor(() => expect(frame(container)?.getAttribute('src')).toBeNull())
    expect(frame(container)!.getAttribute('sandbox')).toBe('')
    expect(calls('html_preview_close')).toHaveLength(1)
    // And on once more: a fresh page, not the closed one.
    fireEvent.click(screen.getByTestId('explorer-scripts-toggle'))
    await waitFor(() => expect(frame(container)?.getAttribute('src')).toMatch(/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2$/))
  })

  it('closing the file takes the page down too', async () => {
    const { container, unmount } = render(<FilePreview node={node} root="/repo" onClose={() => {}} />)
    await waitFor(() => expect(frame(container)).not.toBeNull())
    fireEvent.click(screen.getByTestId('explorer-scripts-toggle'))
    await waitFor(() => expect(frame(container)?.getAttribute('src')).toBeTruthy())
    unmount()
    expect(calls('html_preview_close')).toHaveLength(1)
  })

  it('in the browser build the page goes in as srcdoc with its own closed policy that allows inline script', async () => {
    tauri.on = false
    const { container } = render(<FilePreview node={node} root="/repo" onClose={() => {}} />)
    await waitFor(() => expect(frame(container)).not.toBeNull())
    fireEvent.click(screen.getByTestId('explorer-scripts-toggle'))
    await waitFor(() => expect(frame(container)?.getAttribute('srcdoc')).toContain('Content-Security-Policy'))
    expect(frame(container)!.getAttribute('srcdoc')).toContain("script-src 'unsafe-inline'")
    expect(frame(container)!.getAttribute('sandbox')).toBe('allow-scripts')
  })
})
