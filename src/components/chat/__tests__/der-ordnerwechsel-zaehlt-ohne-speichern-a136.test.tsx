// @vitest-environment jsdom
/**
 * A136 Punkt 8 (David, 11.12.2026, Windows 3.1.6): "er klickt, aber es
 * aktualisiert sich nichts".
 *
 * Ein Weg dorthin war der Ordnerdialog der Plakette: in der Ansicht
 * "Workspace folders" setzten "Change…" und "Add another repo" nur einen
 * Entwurf. Wer danach mit x, Esc, einem Klick daneben oder Cancel schloss,
 * verlor den eben gewaehlten Ordner ohne ein Wort. Aus der Plakette zaehlt
 * jetzt jede Aenderung sofort; der Knopf heisst dort "Close".
 *
 * Lauf: npx vitest run src/components/chat/__tests__/der-ordnerwechsel-zaehlt-ohne-speichern-a136.test.tsx
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('../../../api/backend', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  backendCall: vi.fn(),
  isTauri: () => true,
}))

import { AgentWorkspaceBadge } from '../AgentWorkspaceBadge'
import { AgentWorkspaceDialog } from '../AgentWorkspaceDialog'
import { backendCall } from '../../../api/backend'
import { useAgentModeStore } from '../../../stores/agentModeStore'
import { useChatStore } from '../../../stores/chatStore'
import { useSettingsStore } from '../../../stores/settingsStore'

const call = vi.mocked(backendCall)
const A = 'C:\\Users\\david\\alt'
const B = 'D:\\code\\neu'
const R = 'D:\\code\\repo-b'
let CONV = ''

beforeEach(() => {
  cleanup()
  call.mockReset()
  useChatStore.setState({ conversations: [], activeConversationId: null })
  CONV = useChatStore.getState().createConversation('m', '')
  useChatStore.getState().setActiveConversation(CONV)
  useAgentModeStore.setState({ agentModeActive: { [CONV]: true }, workspaces: { [CONV]: { kind: 'folder', path: A, extraPaths: [] } }, lastFolder: undefined })
  useSettingsStore.getState().updateSettings({ defaultWorkspace: null })
})

const ws = () => useAgentModeStore.getState().workspaces[CONV]

describe('aus der Plakette zaehlt der Ordnerwechsel sofort', () => {
  it('Change… setzt den Ordner des Chats, ohne Save, und die Plakette zeigt ihn', async () => {
    render(<AgentWorkspaceBadge />)
    fireEvent.click(screen.getByTestId('agent-workspace-pill'))
    call.mockResolvedValueOnce(B)
    fireEvent.click(screen.getByTestId('agent-workspace-change-primary'))
    await waitFor(() => expect(ws()).toEqual({ kind: 'folder', path: B, extraPaths: [] }))
    expect(screen.getByText('Close')).toBeTruthy()
    fireEvent.click(screen.getByText('Close'))
    expect(ws()?.path).toBe(B)
    expect(screen.getByTestId('agent-workspace-pill').textContent).toContain('neu')
  })

  it('Add another repo zaehlt sofort, die Plakette zeigt +1', async () => {
    render(<AgentWorkspaceBadge />)
    fireEvent.click(screen.getByTestId('agent-workspace-pill'))
    call.mockResolvedValueOnce(R)
    fireEvent.click(screen.getByTestId('agent-workspace-add-extra'))
    await waitFor(() => expect(ws()?.extraPaths).toEqual([R]))
    fireEvent.click(screen.getByText('Close'))
    expect(screen.getByTestId('agent-workspace-pill').textContent).toContain('alt +1')
  })

  it('ein abgebrochener Ordnerdialog aendert nichts', async () => {
    render(<AgentWorkspaceBadge />)
    fireEvent.click(screen.getByTestId('agent-workspace-pill'))
    call.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByTestId('agent-workspace-add-extra'))
    await waitFor(() => expect(call).toHaveBeenCalled())
    expect(ws()).toEqual({ kind: 'folder', path: A, extraPaths: [] })
  })
})

describe('ohne laufenden Chat bleibt der Entwurf ein Entwurf', () => {
  it('Cancel verwirft, wie bisher', async () => {
    const onChoose = vi.fn()
    render(<AgentWorkspaceDialog open conversationId="x" initialWorkspace={{ kind: 'folder', path: A, extraPaths: [] }} onChoose={onChoose} onClose={() => {}} />)
    call.mockResolvedValueOnce(B)
    fireEvent.click(screen.getByTestId('agent-workspace-change-primary'))
    await waitFor(() => expect(screen.getByTestId('agent-workspace-primary').textContent).toContain(B))
    expect(screen.getByText('Cancel')).toBeTruthy()
    expect(onChoose).not.toHaveBeenCalled()
  })
})
