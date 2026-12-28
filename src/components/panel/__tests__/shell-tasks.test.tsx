// @vitest-environment jsdom
/** The servers of a chat: what its own shell announced counts while it runs. */
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'

vi.mock('../terminal-session', async (orig) => ({
  ...(await orig<typeof import('../terminal-session')>()),
  terminalOutputOf: () => '  Local: http://localhost:5173/',
}))
import { useTerminalStore, type TerminalSession } from '../terminal-session'
import { useServers } from '../shell-tasks'

const shell = (status: TerminalSession['status']) => useTerminalStore.setState({ sessions: { c1: { conversationId: 'c1', id: 's', cwd: '/w', status } } })
afterEach(cleanup)

it('offers the server of a shell, and no longer once the shell ended', async () => {
  shell('running')
  const { result } = renderHook(() => useServers('c1'))
  await waitFor(() => expect(result.current).toEqual(['http://localhost:5173/']))
  shell('ended')
  await waitFor(() => expect(result.current).toEqual([]), { timeout: 4000 })
})
