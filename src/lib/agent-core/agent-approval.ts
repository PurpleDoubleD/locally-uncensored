/**
 * Approval of the agent's commands, held in Rust (314, 27.11.2026).
 *
 * The guard itself lives in src-tauri/src/agent_approval.rs. With it on,
 * `shell_execute`, `execute_code` and `shell_task_start` run a call only when
 * it carries an approval Rust issued for exactly that command, folder and
 * chat. This module is the window's half:
 *
 * - `obtainApproval` asks Rust for that approval right before the command is
 *   sent (api/mcp/builtin-tools.ts, the one place the three commands are
 *   called from). Rust answers from its own policy: granted, ask, blocked.
 *   An `ask` is answered here only when a person approved this very call
 *   (the Approve button, the paired phone, the Code tab card) or the user
 *   gave the run that right when making it (a watcher with terminal access).
 *   In the position "system" Rust shows a system dialog itself and the
 *   window does not answer at all.
 * - `guardLevel` lets the approval gates of the chat, the Code tab, the
 *   sub-agents, workflows and voice know in advance what Rust will say, from
 *   the mirrored policy and the same rule matcher (command-rules.ts, kept in
 *   step with Rust by a shared fixture): in position "on" a call Rust will ask
 *   about gets the approval card, in position "system" it gets none, because
 *   the system dialog asks.
 *
 * With the guard off nothing here calls Rust and every payload stays exactly
 * as it was.
 *
 * THE HONEST LIMIT. Position "on" closes the paths around the approval: a
 * code path that sends a command without asking gets no approval and is
 * refused. It does not protect against a taken-over window, which can answer
 * its own ask. That takes position "system" together with the agent sandbox.
 */

import { create } from 'zustand'
import { backendCall } from '../../api/backend'
import { isTauri } from '../../api/in-tauri'
import type { PermissionLevel } from '../../api/mcp/types'
import type { ApprovalGate, ExecutionRequest } from '../../api/agents/tool-executor'
import { commandAllowedByRules, isPlainShellCall } from './command-rules'
import { turnCaps } from '../remote-turn-caps'

export type ApprovalGuardMode = 'off' | 'on' | 'system'

/** Mirrors `agent_approval::DEFAULT_MODE`. */
export const DEFAULT_APPROVAL_GUARD: ApprovalGuardMode = 'off'

export interface ApprovalPolicy {
  terminal: PermissionLevel
  chats: Record<string, PermissionLevel>
  rules: Record<string, string[]>
}

/** `agent_approval_status` in Rust. */
export interface ApprovalGuardStatus {
  mode: ApprovalGuardMode
  policy: ApprovalPolicy
}

export type ApprovalKind = 'shell' | 'code' | 'task'

interface ApprovalAnswer {
  decision: 'granted' | 'ask' | 'blocked' | 'denied'
  id: string | null
  by: string
  reason: string | null
  mode: ApprovalGuardMode
}

// ─── The mirror of the Rust state ───

let mirror: ApprovalGuardStatus | null = null
const listeners = new Set<(s: ApprovalGuardStatus | null) => void>()

/** The last state Rust reported, or null before the first answer. */
export function approvalGuardState(): ApprovalGuardStatus | null {
  return mirror
}

export function setApprovalGuardMirror(s: ApprovalGuardStatus | null): void {
  mirror = s
  for (const fn of listeners) {
    try { fn(s) } catch { /* a listener never stops the guard */ }
  }
}

export function subscribeApprovalGuard(fn: (s: ApprovalGuardStatus | null) => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export async function readApprovalGuard(): Promise<ApprovalGuardStatus | null> {
  if (!isTauri()) return null
  const s = await backendCall<ApprovalGuardStatus>('agent_approval_status')
  setApprovalGuardMirror(s)
  return s
}

async function ensureMirror(): Promise<ApprovalGuardStatus | null> {
  if (mirror) return mirror
  try {
    return await readApprovalGuard()
  } catch {
    return null
  }
}

/** Switch the guard. Loosening asks in a window of the system; the answer is the state after that. */
export async function setApprovalGuardMode(mode: ApprovalGuardMode, seed?: ApprovalPolicy): Promise<ApprovalGuardStatus> {
  const s = await backendCall<ApprovalGuardStatus>('agent_approval_set_mode', { mode, seed: seed ?? null })
  setApprovalGuardMirror(s)
  return s
}

/** Hand Rust the whole policy. Loosening asks in a window of the system. */
export async function setApprovalPolicy(policy: ApprovalPolicy): Promise<ApprovalGuardStatus> {
  const s = await backendCall<ApprovalGuardStatus>('agent_approval_set_policy', { policy })
  setApprovalGuardMirror(s)
  return s
}

// ─── Who said yes ───

/** As long as Rust keeps an approval good. */
const HUMAN_YES_MS = 10 * 60 * 1000
const HUMAN_YES_MAX = 500
const humanYes = new Map<string, number>()
const approvedArgs = new WeakSet<object>()

/**
 * A person approved this tool call (a click, the phone, the Code tab card).
 * Called where the answer arrives (lib/approval-queue, stores/codexConfirmStore,
 * the voice bridge), keyed by the call id the executor later sees as
 * `run.toolCallId`.
 */
export function noteHumanApproval(toolCallId: string | null | undefined): void {
  if (!toolCallId) return
  const now = Date.now()
  humanYes.set(toolCallId, now)
  if (humanYes.size > HUMAN_YES_MAX) {
    for (const [k, at] of humanYes) {
      if (humanYes.size <= HUMAN_YES_MAX && now - at < HUMAN_YES_MS) break
      humanYes.delete(k)
    }
  }
}

/**
 * The same, for a caller that runs the tool without a run context and so
 * without a call id (lib/workflow-engine.ts): the approved arguments object
 * itself, which reaches the executor unchanged.
 */
export function noteHumanApprovalForArgs(args: object | null | undefined): void {
  if (args && typeof args === 'object') approvedArgs.add(args)
}

export function humanApproved(toolCallId: string | null | undefined, args?: object | null): boolean {
  if (args && typeof args === 'object' && approvedArgs.has(args)) return true
  if (!toolCallId) return false
  const at = humanYes.get(toolCallId)
  return at !== undefined && Date.now() - at < HUMAN_YES_MS
}

/** Test seam only. */
export function resetApprovalGuardForTests(): void {
  mirror = null
  humanYes.clear()
  listeners.clear()
  useApprovalWaitStore.setState({ waiting: {} })
}

/**
 * A right the user gave a run when making it, which Rust does not know: a
 * watcher with terminal access (lib/watchers/caps.ts) runs its commands
 * without a card by the user's choice at creation. Counted only in position
 * "on"; in position "system" the system dialog asks a watcher too.
 */
function windowGrant(conversationId: string | null | undefined): boolean {
  return turnCaps(conversationId ?? undefined)?.terminal === 'auto'
}

// ─── What Rust will say ───

/**
 * Tools whose executor sends one of the three commands. The retired names
 * still run through runRetiredTool (lib/retired-tools.ts).
 */
export const APPROVAL_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  'shell_execute',
  'code_execute',
  'shell_execute_background',
  'run_tests',
  'git_status',
  'git_log',
  'git_diff',
  'git_commit',
  'git_push',
  'gh_pr_create',
  'pr_resume',
])

/** shell_execute with `task` reads or stops a background task and runs nothing new. */
function runsNothing(toolName: string, args: Record<string, unknown> | undefined): boolean {
  if (toolName !== 'shell_execute') return false
  const task = typeof args?.task === 'string' ? args.task : ''
  const command = typeof args?.command === 'string' ? args.command.trim() : ''
  const id = args?.task_id ?? args?.id
  if (task === 'list') return true
  if (task === 'status' || task === 'kill') return !!id || !command
  return false
}

export type ApprovalPrediction = 'none' | 'ask' | 'system' | 'blocked'

export interface ApprovalContext {
  conversationId: string | null | undefined
  /** stores/commandRulesStore ruleScope() of the run. */
  scope: string | null | undefined
}

/**
 * What Rust will answer for this call, from the mirrored policy. 'none' when
 * the guard is off, the tool runs no command, or Rust will grant it.
 */
export function approvalPrediction(
  toolName: string,
  args: Record<string, unknown> | undefined,
  ctx: ApprovalContext,
): ApprovalPrediction {
  const s = mirror
  if (!s || s.mode === 'off') return 'none'
  if (!APPROVAL_GUARDED_TOOLS.has(toolName) || runsNothing(toolName, args)) return 'none'
  const conv = ctx.conversationId ?? null
  // Position "system" counts only what is not tied to a chat, as Rust does
  // (agent_approval.rs `evaluate`): the global level and folder rules.
  const globalOnly = s.mode === 'system'
  const level = (!globalOnly && conv && s.policy.chats[conv]) || s.policy.terminal
  if (level === 'blocked') return 'blocked'
  if (level === 'auto') return 'none'
  const command = typeof args?.command === 'string' ? args.command.trim() : ''
  const scopeCounts = !!ctx.scope && !(globalOnly && ctx.scope.startsWith('chat:'))
  if (toolName === 'shell_execute' && command && scopeCounts && isPlainShellCall(args) && commandAllowedByRules(command, s.policy.rules[ctx.scope!] ?? [])) {
    return 'none'
  }
  if (s.mode === 'on' && windowGrant(conv)) return 'none'
  return s.mode === 'system' ? 'system' : 'ask'
}

/**
 * The level an approval gate uses, with the guard folded in. Blocked stays
 * blocked; a call Rust will ask about gets the card in position "on" and no
 * card in position "system", where the system dialog asks instead.
 */
export function guardLevel(
  level: PermissionLevel,
  toolName: string,
  args: Record<string, unknown> | undefined,
  ctx: ApprovalContext,
): PermissionLevel {
  if (level === 'blocked') return 'blocked'
  switch (approvalPrediction(toolName, args, ctx)) {
    case 'blocked': return 'blocked'
    case 'ask': return 'confirm'
    case 'system': return 'auto'
    default: return level
  }
}

/**
 * An approval gate (api/agents/tool-executor ApprovalGate) with the guard in
 * front. With the guard off, or for a call Rust will grant, the gate decides
 * as before. A call Rust will block is refused; one it will ask about goes to
 * `ask` (the surface's own card) in position "on" and through without a card
 * in position "system", where the system dialog asks.
 */
export function withApprovalGuard(
  inner: ApprovalGate,
  ask: (req: ExecutionRequest) => Promise<boolean>,
  ctxOf: (req: ExecutionRequest) => ApprovalContext,
): ApprovalGate {
  return async (req, tool) => {
    switch (approvalPrediction(req.toolName, req.args, ctxOf(req))) {
      case 'blocked': return false
      case 'system': return true
      case 'ask': return ask(req)
      default: return inner(req, tool)
    }
  }
}

// ─── Nothing is loosened from the phone ───

/** What the phone reads when it asked for "allow for this chat" while the guard is on. */
export const PHONE_CANNOT_LOOSEN =
  'Approved this once. LU\'s approval check is on, so allowing commands for the whole chat can only be done at the computer.'

/**
 * Would "allow for this chat" from the paired phone loosen what the guard
 * holds? Then it must not happen: a lasting loosening is made at the
 * computer, in a system dialog, never from the phone. Single approvals of a
 * call from the phone stay as they are.
 */
export function phoneMayNotLoosen(toolName: string, category: string | undefined): boolean {
  const s = mirror
  if (!s || s.mode === 'off') return false
  return category === 'terminal' || APPROVAL_GUARDED_TOOLS.has(toolName)
}

// ─── While the system dialog waits ───

interface ApprovalWaitState {
  /** toolCallId → the call waits for the system dialog. */
  waiting: Record<string, true>
}

export const useApprovalWaitStore = create<ApprovalWaitState>(() => ({ waiting: {} }))

/** The line the chat shows under a call whose question waits in the system dialog. */
export const SYSTEM_DIALOG_WAIT_LINE = 'The question waits in a system dialog. Answer it there.'

function markWaiting(toolCallId: string | undefined): () => void {
  if (!toolCallId) return () => {}
  useApprovalWaitStore.setState((s) => ({ waiting: { ...s.waiting, [toolCallId]: true } }))
  return () => {
    useApprovalWaitStore.setState((s) => {
      const { [toolCallId]: _gone, ...rest } = s.waiting
      return { waiting: rest }
    })
  }
}

// ─── The approval for one command ───

/** What the model reads when Rust asked and nobody here was asked. */
export const NOT_ASKED =
  'Not run: this command needs the user\'s approval, and this run did not ask for it. Tell the user it was not run.'

export interface ApprovalCaller {
  /** The agent tool that sends the command. */
  tool: string
  /** The run, for the chat, the folder and the call id. */
  run?: {
    conversationId?: string | null
    toolCallId?: string
  } | null
  /** The tool's own arguments object, for callers without a call id. */
  args?: object | null
  /** stores/commandRulesStore ruleScope() of the run. */
  scope: string | null
  conversationId: string | null
}

const FIELDS: Record<ApprovalKind, readonly string[]> = {
  shell: ['command', 'args', 'cwd', 'shell', 'stdin', 'chatId', 'workingDirectory', 'callId'],
  code: ['code', 'chatId', 'workingDirectory', 'callId'],
  task: ['command', 'cwd', 'shell', 'chatId', 'workingDirectory'],
}

async function audit(caller: ApprovalCaller, kind: ApprovalKind, payload: Record<string, unknown>, a: ApprovalAnswer, step: string): Promise<void> {
  const convId = caller.conversationId
  if (!convId) return
  try {
    const { useToolAuditStore } = await import('../../stores/toolAuditStore')
    const text = String(payload.command ?? payload.code ?? '')
    const store = useToolAuditStore.getState()
    const ok = a.decision === 'granted'
    const aid = store.record({
      convId,
      // Its own id: the call's id belongs to the call's own row.
      toolCallId: `approval:${a.id ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`}`,
      toolName: 'approval_guard',
      args: { kind, tool: caller.tool, step, decision: a.decision, by: a.by, command: text.length > 300 ? `${text.slice(0, 300)}…` : text },
      ...(caller.run?.toolCallId ? { parentToolCallId: caller.run.toolCallId } : {}),
      status: 'running',
    })
    store.complete(aid, {
      status: ok ? 'completed' : a.decision === 'ask' ? 'pending_approval' : 'rejected',
      completedAt: Date.now(),
      resultPreview: ok ? `Approved by ${a.by}.` : a.reason ?? (a.decision === 'ask' ? 'Rust asks for an approval.' : 'Not approved.'),
    })
  } catch {
    // The log is a convenience; the decision stands without it.
  }
}

/**
 * The approval id to send with one command, or undefined with the guard off.
 * Throws the sentence for the model when the command must not run.
 */
export async function obtainApproval(
  kind: ApprovalKind,
  payload: Record<string, unknown>,
  caller: ApprovalCaller,
): Promise<string | undefined> {
  if (!isTauri()) return undefined
  const state = await ensureMirror()
  if (!state || state.mode === 'off') return undefined
  const request: Record<string, unknown> = { kind, tool: caller.tool, conversationId: caller.conversationId, scope: caller.scope }
  for (const k of FIELDS[kind]) if (payload[k] !== undefined) request[k] = payload[k]
  const done = state.mode === 'system' ? markWaiting(caller.run?.toolCallId) : () => {}
  let answer: ApprovalAnswer
  try {
    answer = await backendCall<ApprovalAnswer>('agent_approval_request', { request })
  } finally {
    done()
  }
  if (answer.mode !== state.mode) void readApprovalGuard().catch(() => {})
  void audit(caller, kind, payload, answer, 'request')
  if (answer.decision === 'granted') return answer.id ?? undefined
  if (answer.decision === 'ask' && answer.id) {
    const by = humanApproved(caller.run?.toolCallId, caller.args) ? 'user' : windowGrant(caller.conversationId) ? 'watcher' : null
    if (by) {
      const decided = await backendCall<ApprovalAnswer>('agent_approval_decide', { id: answer.id, approve: true })
      void audit(caller, kind, payload, { ...decided, by: `app (${by})` }, 'decide')
      if (decided.decision === 'granted' && decided.id) return decided.id
      throw new Error(decided.reason ?? NOT_ASKED)
    }
    await backendCall('agent_approval_decide', { id: answer.id, approve: false }).catch(() => {})
    void audit(caller, kind, payload, { ...answer, decision: 'denied', reason: NOT_ASKED }, 'decide')
    throw new Error(NOT_ASKED)
  }
  throw new Error(answer.reason ?? 'Not run: the approval guard said no. Tell the user it was not run.')
}
