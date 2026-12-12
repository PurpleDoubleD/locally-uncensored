/**
 * 3.1.7 (lib/agent-reach.ts, Auftrag Punkt 7): eine Karte, die wegen eines
 * Ortes ausserhalb der Ordner des Chats fragt, beantwortet nur jemand am
 * Rechner mit Ja. Das Handy darf Nein sagen.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { answerApproval, enqueueApproval, listApprovals, removeApproval, type ApprovalEntry } from '../approval-queue'
import { useCodexConfirmStore } from '../../stores/codexConfirmStore'
import type { AgentToolCall } from '../../types/agent-mode'

const REACH = { outside: ['/Users/t/Desktop/a.py'], risks: [] as never[] }

function entry(id: string, reach?: typeof REACH): { e: ApprovalEntry; answer: () => boolean | undefined } {
  let got: boolean | undefined
  const toolCall = { id, toolName: 'shell_execute', args: {}, status: 'pending_approval', timestamp: 1, ...(reach ? { reach } : {}) } as AgentToolCall
  return { e: { toolCall, resolve: (ok: boolean) => { got = ok } }, answer: () => got }
}

afterEach(() => {
  for (const call of listApprovals('c1')) answerApproval('c1', call.id, false, 'desktop')
})

describe('die Warteschlange des Agent-Chats', () => {
  it('ein Ja vom Handy auf eine Karte fuer draussen zaehlt nicht', () => {
    const { e, answer } = entry('r1', REACH)
    enqueueApproval('c1', e)
    expect(answerApproval('c1', 'r1', true, 'phone')).toBe(false)
    expect(answer()).toBeUndefined()
    expect(answerApproval('c1', 'r1', true, 'desktop')).toBe(true)
    expect(answer()).toBe(true)
  })

  it('ein Nein vom Handy zaehlt', () => {
    const { e, answer } = entry('r2', REACH)
    enqueueApproval('c1', e)
    expect(answerApproval('c1', 'r2', false, 'phone')).toBe(true)
    expect(answer()).toBe(false)
  })

  it('NEGATIVKONTROLLE: eine Karte ohne Ort beantwortet das Handy wie bisher', () => {
    const { e, answer } = entry('r3')
    enqueueApproval('c1', e)
    expect(answerApproval('c1', 'r3', true, 'phone')).toBe(true)
    expect(answer()).toBe(true)
    removeApproval('c1', e)
  })
})

describe('die Karte des Code-Tabs', () => {
  it('ein Ja vom Handy auf eine Karte fuer draussen zaehlt nicht, ein Nein schon', async () => {
    const store = useCodexConfirmStore.getState()
    const req = { toolName: 'shell_execute', command: 'python3 a.py', args: {}, cloudReason: false, reach: REACH }
    const asked = store.ask(req)
    expect(useCodexConfirmStore.getState().answerRequest(req, true)).toBe(false)
    expect(useCodexConfirmStore.getState().answerRequest(req, false)).toBe(true)
    await expect(asked).resolves.toBe(false)
  })
})
