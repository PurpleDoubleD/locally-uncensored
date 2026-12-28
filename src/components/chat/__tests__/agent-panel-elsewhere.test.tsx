// @vitest-environment jsdom
/**
 * B1 (3.0.1, Orchestrator-Entscheid): "Unterhaltung wechseln beendet NICHT"
 * einen Hintergrundauftrag, der Kunde darf ihn bewusst weiterlaufen lassen.
 * Vorher haengte das ganze Panel an `activeConversationId`, beim Wechsel in
 * eine andere Unterhaltung verschwand jede Spur, obwohl anderswo noch etwas
 * lief und Credits kostete. Diese Tests fahren den echten agentTaskStore und
 * das echte rechte Panel (4.0.0: sein Ueberblick) samt Schalter, keine
 * Attrappe.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PanelToggle } from '../../panel/PanelToggle'
import { SidePanel } from '../../panel/SidePanel'
import { useAgentTaskStore } from '../../../stores/agentTaskStore'
import { useChatStore } from '../../../stores/chatStore'
import { useSidePanelStore } from '../../../stores/sidePanelStore'

const HERE = 'conv-here'
const THERE = 'conv-there'

function starte(id: string, convId: string, controller = new AbortController()) {
  useAgentTaskStore.getState().start({
    id,
    convId,
    goal: 'goal ' + id,
    context: '',
    background: true,
    startedAt: Date.now(),
    controller,
  })
  return controller
}

beforeEach(() => {
  cleanup()
  useAgentTaskStore.setState({ byConv: {} })
  useChatStore.setState({ activeConversationId: HERE })
  useSidePanelStore.setState({ open: { code: true, chat: true }, view: {} })
})

describe('the right panel: background work in another chat stays visible', () => {
  it('shows nothing when no conversation has a background task', () => {
    render(<SidePanel surface="chat" />)
    expect(screen.queryByTestId('agent-panel')).toBeNull()
    expect(screen.queryByTestId('agent-panel-elsewhere-bar')).toBeNull()
  })

  it('the active chat has none, but another chat is still running: the panel says so', () => {
    starte('t1', THERE)
    render(<SidePanel surface="chat" />)
    expect(screen.getByTestId('agent-panel-elsewhere-bar')).toBeTruthy()
    expect(screen.getByText('1 agent in another chat')).toBeTruthy()
    expect(screen.getByText(/costs credits/)).toBeTruthy()
  })

  it('Stop all in the elsewhere bar cancels the OTHER conversation, not the active one', () => {
    const hereCtrl = starte('t-here', HERE)
    const thereCtrl = starte('t-there', THERE)
    render(<SidePanel surface="chat" />)
    fireEvent.click(screen.getByTestId('agent-panel-elsewhere-stop-all'))
    expect(thereCtrl.signal.aborted).toBe(true)
    expect(hereCtrl.signal.aborted).toBe(false)
  })

  it('stays visible even folded, also in a plain chat that has nothing else to show', () => {
    starte('t2', THERE)
    useSidePanelStore.setState({ open: { code: false, chat: false } })
    render(<><PanelToggle /><SidePanel surface="chat" /></>)
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(screen.getByTestId('panel-mark').textContent).toBe('1')
    expect(screen.getByTestId('panel-toggle').getAttribute('title')).toContain('1 running in other chats, costs credits')
  })
})
