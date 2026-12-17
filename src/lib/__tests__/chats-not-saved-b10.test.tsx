// @vitest-environment jsdom
/**
 * B10 (Linux check of 3.1.8): deb first, then the AppImage for the same user.
 * The AppImage's older WebKit cannot open the IndexedDB the deb's newer one
 * wrote ("IndexedDB read failed ... Unable to establish IDB database file",
 * 297 lines at the first start). LU held every write back, which keeps the
 * saved chats safe, and said nothing: chats started in the AppImage were gone
 * after the next start. Now the shell says so, and on Linux why.
 *
 * Driven through the real idbStorage with an IndexedDB whose open fails the
 * way WebKit 2.50 failed on the Linux test machine.
 *
 * Run: npx vitest run src/lib/__tests__/chats-not-saved-b10.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, render, screen } from '@testing-library/react'

const WEBKIT_250 = 'UnknownError: Unable to establish IDB database file'

function indexedDBThatCannotOpen() {
  return {
    open: () => {
      const req: Record<string, unknown> = { onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null, result: null, error: new DOMException(WEBKIT_250.replace('UnknownError: ', ''), 'UnknownError') }
      queueMicrotask(() => (req.onerror as (() => void) | null)?.())
      return req
    },
  }
}

const linux = { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)' }

beforeEach(() => { vi.resetModules() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('B10: a chat store the AppImage cannot open', () => {
  it('the read fails, the write is held back, and the failure carries the WebKit words', async () => {
    vi.stubGlobal('indexedDB', indexedDBThatCannotOpen())
    const { idbStorage, hasFailedRead } = await import('../idbStorage')
    const { storageReadFailures } = await import('../storage-health')
    const { chatReadFailure } = await import('../chats-not-saved')
    expect(await idbStorage.getItem('chat-conversations')).toBeNull()
    expect(hasFailedRead('chat-conversations')).toBe(true)
    const failure = chatReadFailure(storageReadFailures())
    expect(failure?.error).toContain('Unable to establish IDB database file')
  })

  it('the shell says that new chats are not kept, and on Linux why and what helps', async () => {
    vi.stubGlobal('indexedDB', indexedDBThatCannotOpen())
    vi.stubGlobal('navigator', { ...navigator, ...linux })
    const { idbStorage } = await import('../idbStorage')
    const { ChatsNotSavedHint } = await import('../../components/layout/ChatsNotSavedHint')
    render(<ChatsNotSavedHint />)
    expect(screen.queryByTestId('chats-not-saved-hint')).toBeNull()
    await act(async () => { await idbStorage.getItem('chat-conversations') })
    const text = screen.getByTestId('chats-not-saved-hint').textContent ?? ''
    expect(text).toContain('will be gone after LU closes')
    expect(text).toContain('Your saved chats are not touched')
    expect(text).toContain('Open LU from the .deb package')
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('NEGATIVE CONTROL: a readable store shows nothing, and a read that recovers takes the notice away', async () => {
    const { chatsNotSavedText, chatReadFailure } = await import('../chats-not-saved')
    expect(chatsNotSavedText(null, 'linux')).toBeNull()
    expect(chatReadFailure([{ key: 'memory-store', error: WEBKIT_250, noSpace: false, at: 1 }])).toBeNull()
    const { reportStorageReadFailure, reportStorageReadOk } = await import('../storage-health')
    const { ChatsNotSavedHint } = await import('../../components/layout/ChatsNotSavedHint')
    render(<ChatsNotSavedHint />)
    act(() => reportStorageReadFailure({ key: 'chat-conversations', error: WEBKIT_250 }))
    expect(screen.getByTestId('chats-not-saved-hint')).toBeTruthy()
    act(() => reportStorageReadOk('chat-conversations'))
    expect(screen.queryByTestId('chats-not-saved-hint')).toBeNull()
  })

  it('the WebKit reason is named only on Linux, a full disk says so', async () => {
    const { chatsNotSavedText } = await import('../chats-not-saved')
    const failure = { key: 'chat-conversations', error: WEBKIT_250, noSpace: false, at: 1 }
    expect(chatsNotSavedText(failure, 'linux')).toContain('AppImage')
    expect(chatsNotSavedText(failure, 'windows')).not.toContain('AppImage')
    expect(chatsNotSavedText({ ...failure, error: 'QuotaExceededError', noSpace: true }, 'linux')).toContain('The disk looks full')
  })

  it('the shell shows it under the restore hint', () => {
    const shell = readFileSync(resolve(__dirname, '../../components/layout/AppShell.tsx'), 'utf8')
    const rescue = shell.indexOf('<ChatRescueHint />')
    const hint = shell.indexOf('<ChatsNotSavedHint />')
    expect(rescue).toBeGreaterThan(0)
    expect(hint).toBeGreaterThan(rescue)
  })
})
