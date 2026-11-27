/**
 * Keeps the terminal level and the "Always allow" rules in step with LU's
 * approval guard in Rust (314, lib/agent-core/agent-approval.ts).
 *
 * With the guard on, Rust holds them (agent-approval.json) and decides with
 * them. The app's stores (permissionStore: the terminal row, globally and per
 * chat; commandRulesStore: the rules) stay what the settings and the cards
 * show and change, and become a mirror:
 *
 * - every change there goes to Rust as the whole policy; Rust takes what
 *   tightens at once and asks in a system dialog about what loosens;
 * - whatever Rust answers is written back, so a declined loosening shows the
 *   old value again.
 *
 * With the guard off nothing is sent and the stores work as before.
 */

import type { PermissionLevel } from '../../api/mcp/types'
import { usePermissionStore } from '../../stores/permissionStore'
import { useCommandRulesStore } from '../../stores/commandRulesStore'
import {
  approvalGuardState,
  readApprovalGuard,
  setApprovalGuardMode,
  setApprovalPolicy,
  subscribeApprovalGuard,
  type ApprovalGuardMode,
  type ApprovalGuardStatus,
  type ApprovalPolicy,
} from './agent-approval'

/** The terminal part of the app's stores, as a Rust policy. */
export function policyFromStores(): ApprovalPolicy {
  const p = usePermissionStore.getState()
  const chats: Record<string, PermissionLevel> = {}
  for (const [conv, o] of Object.entries(p.conversationOverrides)) {
    if (o?.terminal) chats[conv] = o.terminal
  }
  const rules: Record<string, string[]> = {}
  for (const [scope, list] of Object.entries(useCommandRulesStore.getState().rules)) {
    if (list.length) rules[scope] = [...list]
  }
  return { terminal: p.globalPermissions.terminal, chats, rules }
}

function canonical(p: ApprovalPolicy): string {
  const sortObj = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  return JSON.stringify({ terminal: p.terminal, chats: sortObj(p.chats ?? {}), rules: sortObj(p.rules ?? {}) })
}

export function samePolicy(a: ApprovalPolicy, b: ApprovalPolicy): boolean {
  return canonical(a) === canonical(b)
}

let applying = false

/** Write Rust's policy into the stores. Only what differs is written. */
export function applyPolicyToStores(policy: ApprovalPolicy): void {
  if (samePolicy(policyFromStores(), policy)) return
  applying = true
  try {
    usePermissionStore.setState((s) => {
      const overrides = { ...s.conversationOverrides }
      for (const conv of Object.keys(overrides)) {
        const own = overrides[conv]
        if (own?.terminal !== undefined && !(conv in policy.chats)) {
          const { terminal: _dropped, ...rest } = own
          overrides[conv] = rest
        }
      }
      for (const [conv, level] of Object.entries(policy.chats)) {
        overrides[conv] = { ...(overrides[conv] ?? {}), terminal: level }
      }
      return {
        globalPermissions: { ...s.globalPermissions, terminal: policy.terminal },
        conversationOverrides: overrides,
      }
    })
    const rules: Record<string, string[]> = {}
    for (const [scope, list] of Object.entries(policy.rules)) rules[scope] = [...list]
    useCommandRulesStore.setState({ rules })
  } finally {
    applying = false
  }
}

/**
 * Why Rust did not take the last change of a level or rule, in its words. On
 * Linux without zenity it cannot ask; the level sprang back and the page said
 * nothing (second Linux run, 27.11.2026). Gone with the next change it takes.
 */
let refusal: string | null = null
const refusalListeners = new Set<() => void>()
function setRefusal(next: string | null): void {
  if (refusal === next) return
  refusal = next
  for (const f of refusalListeners) f()
}
export function policyRefusal(): string | null {
  return refusal
}
export function subscribePolicyRefusal(f: () => void): () => void {
  refusalListeners.add(f)
  return () => { refusalListeners.delete(f) }
}

let pushing: Promise<void> = Promise.resolve()

/** A store changed: hand Rust the new policy, one change after the other. */
function onStoreChange(): void {
  if (applying) return
  const s = approvalGuardState()
  if (!s || s.mode === 'off' || samePolicy(policyFromStores(), s.policy)) return
  pushing = pushing.then(async () => {
    const now = approvalGuardState()
    if (!now || now.mode === 'off') return
    const wanted = policyFromStores()
    if (samePolicy(wanted, now.policy)) return
    try {
      const after = await setApprovalPolicy(wanted)
      setRefusal(null)
      applyPolicyToStores(after.policy)
    } catch (e) {
      setRefusal(e instanceof Error ? e.message : String(e))
      const after = await readApprovalGuard().catch(() => null)
      if (after && after.mode !== 'off') applyPolicyToStores(after.policy)
    }
  })
}

let started = false

/** At launch, in the app window only. */
export async function startApprovalGuardSync(): Promise<void> {
  if (started) return
  started = true
  subscribeApprovalGuard((s) => {
    if (s && s.mode !== 'off') applyPolicyToStores(s.policy)
  })
  usePermissionStore.subscribe(onStoreChange)
  useCommandRulesStore.subscribe(onStoreChange)
  await readApprovalGuard().catch(() => null)
}

/**
 * Switch the guard from the settings. Switching on from off hands Rust the
 * levels and rules the app has now, so nothing the user set changes.
 */
export async function changeApprovalGuardMode(mode: ApprovalGuardMode): Promise<ApprovalGuardStatus> {
  const now = approvalGuardState() ?? await readApprovalGuard()
  const seed = !now || now.mode === 'off' ? policyFromStores() : undefined
  return setApprovalGuardMode(mode, seed)
}

/** Test seam only. */
export function resetApprovalSyncForTests(): void {
  setRefusal(null)
  started = false
  applying = false
  pushing = Promise.resolve()
}
