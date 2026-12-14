// The credits figure of the prompt window (lib/credits-in-composer), with its
// refresh. Desktop strip (CloudCreditsLeft) and phone composer read it alike.
//
// Fresh without polling: the account store already holds the quota (the
// account probe of useCloudAuth fills it). This hook asks the server once
// more only when something was spent here: an answer ended, or an agent or
// Code step reported its usage. Throttled, so a run of fast tool steps makes
// a request every few seconds at most, and the last change is never lost.
// LU Cloud's chat answers carry no credit balance, so there is no figure in
// the answer to take instead (route.ts of the inference API sends only the
// Flash headers).

import { useEffect } from 'react'
import { creditRatesOf } from '../lib/agent-core/credit-rates'
import { composerCredits, composerCreditsShown, nextRequestCredits, type ComposerCredits } from '../lib/credits-in-composer'
import { useChatStore } from '../stores/chatStore'
import { useCloudAuthStore } from '../stores/cloudAuthStore'
import { useGenerationStore } from '../stores/generationStore'
import { useModelStore } from '../stores/modelStore'
import { useSettingsStore } from '../stores/settingsStore'
import { refreshCloudQuota } from './useCloudSession'

/** At most one quota request in this time, however many steps report. */
export const CREDITS_REFRESH_GAP_MS = 4_000

let lastAsked = 0
let pending: ReturnType<typeof setTimeout> | null = null

/** Ask for the quota now, or once the gap is over; extra calls in the gap fold into that one. */
export function scheduleCreditsRefresh(now: number = Date.now()): void {
  if (pending) return
  const wait = Math.max(0, lastAsked + CREDITS_REFRESH_GAP_MS - now)
  pending = setTimeout(() => {
    pending = null
    lastAsked = Date.now()
    void refreshCloudQuota()
  }, wait)
}

/** Tests only. */
export function _resetCreditsRefresh(): void {
  if (pending) clearTimeout(pending)
  pending = null
  lastAsked = 0
}

/** What changes when credits were spent in the active conversation. */
function spendMark(): string {
  const { activeConversationId: id, conversations } = useChatStore.getState()
  if (!id) return ''
  const messages = conversations.find((c) => c.id === id)?.messages ?? []
  const last = messages[messages.length - 1]
  const running = !!useGenerationStore.getState().generating[id]
  return [id, messages.length, last?.agentBlocks?.length ?? 0, last?.usage?.totalTokens ?? 0, last?.usage?.estimated ? 1 : 0, running ? 1 : 0].join('|')
}

/** Context the next request sends again: the newest real usage in the conversation. */
function lastContextTokens(s: { activeConversationId: string | null; conversations: { id: string; messages: { usage?: { totalTokens: number } }[] }[] }): number {
  const messages = s.conversations.find((c) => c.id === s.activeConversationId)?.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const u = messages[i].usage
    if (u && u.totalTokens > 0) return u.totalTokens
  }
  return 0
}

export function useComposerCredits(): ComposerCredits | null {
  const signedIn = useCloudAuthStore((s) => s.status === 'signed-in')
  const quota = useCloudAuthStore((s) => s.quota)
  const activeModel = useModelStore((s) => s.activeModel)
  const appMode = useSettingsStore((s) => s.settings.appMode)
  const contextTokens = useChatStore(lastContextTokens)
  const shown = composerCreditsShown({ signedIn, quota, activeModel, appMode })

  useEffect(() => {
    if (!shown) return
    let before = spendMark()
    const check = () => {
      const now = spendMark()
      if (now === before) return
      const sameChat = now.split('|')[0] === before.split('|')[0]
      before = now
      if (sameChat) scheduleCreditsRefresh()
    }
    const offChat = useChatStore.subscribe(check)
    const offGen = useGenerationStore.subscribe(check)
    return () => {
      offChat()
      offGen()
    }
  }, [shown])

  if (!shown || !quota) return null
  return composerCredits(quota, { nextCost: nextRequestCredits(creditRatesOf(activeModel), contextTokens) })
}
