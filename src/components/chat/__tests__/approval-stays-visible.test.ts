/**
 * G31 (R01c, Mac, 2026-08-07): an agent run sat waiting SEVEN MINUTES on an
 * approval. The Approve/Reject buttons were rendered the whole time, on the
 * tool block, far below the fold, and the list never scrolled to them. All the
 * user saw was a clock icon and a composer offering an empty message box.
 *
 * A waiting approval has no timeout, on purpose: awaitApproval sits OUTSIDE
 * raceWithToolTimeout, because a human may legitimately take a while. That
 * makes being seen the only thing that ever ends the wait, which is why these
 * are guards and not preferences.
 *
 * Run: npx vitest run src/components/chat/__tests__/approval-stays-visible.test.ts
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(resolve(here, rel), 'utf8')
const chatInput = read('../ChatInput.tsx')
const approvalDialog = read('../ApprovalDialog.tsx')
const confirmCard = read('../CodexConfirmDialog.tsx')
const messageList = read('../MessageList.tsx')
const chatView = read('../ChatView.tsx')
const codexView = read('../CodexView.tsx')

describe('a pending approval is always reachable', () => {
  it('the composer renders the strip, so the decision cannot scroll away', () => {
    // The component existed and was imported by nobody: defined, styled,
    // documented as "rendered directly above the ChatInput", and dead. That is
    // exactly how this bug survived.
    expect(chatInput).toContain("import { ApprovalDialog } from './ApprovalDialog'")
    expect(chatInput).toMatch(/pendingApproval && onApprove && onReject && \(/)
    expect(chatInput).toContain('<ApprovalDialog toolCall={pendingApproval}')
  })

  it('the strip is wired to the same callbacks the chat passes down', () => {
    expect(chatInput).toContain('onApprove={onApprove}')
    expect(chatInput).toContain('onReject={onReject}')
    expect(chatView).toContain('pendingApproval={pendingApproval}')
    expect(chatView).toContain('onApprove={approveToolCall}')
    expect(chatView).toContain('onReject={rejectToolCall}')
  })

  it('a new approval pulls the list down with it', () => {
    // The call shape changed with G33 (resumeKey + content wrapper); the
    // approval id staying in the trigger string is what this guard pins.
    expect(messageList).toContain('`${lastMessage?.content ?? \'\'}|${pendingApprovalId ?? \'\'}`')
  })

  // ── Negative controls ────────────────────────────────────────────────────

  it('EXACTLY ONE keyboard layer answers an approval, and it only says no', () => {
    // Two listeners firing on one key would answer TWO entries of the queue.
    // ChatView keeps the layer because it works off screen too. It is Escape
    // alone: no key approves (hooks/useEscapeRejects, e2e/approval-keys).
    expect(approvalDialog).not.toContain('addEventListener')
    expect(approvalDialog).not.toContain('useEscapeRejects(')
    expect(chatView).toContain('useEscapeRejects(pendingApproval?.id ?? null, rejectToolCall)')
    expect(chatView).not.toContain('approveToolCall(')
  })

  it('no approval puts the focus on a button by itself', () => {
    // In the composer autoFocus would yank the caret out of a half-typed
    // message, and the next space or Enter would answer. The Code tab's card
    // did that on Run until 4.0.0.
    expect(approvalDialog).not.toContain('autoFocus')
    expect(confirmCard).not.toContain('autoFocus')
  })

  it('the list still scrolls on plain streaming content', () => {
    // The trigger must keep the content in it, or an ordinary chat answer
    // stops following the stream.
    expect(messageList).toContain('lastMessage?.content')
  })

  it('the Code tab is untouched: it has its own staging queue', () => {
    expect(codexView).not.toContain('pendingApproval=')
  })
})
