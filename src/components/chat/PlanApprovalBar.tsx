// "Approve and run" after a Plan-mode run (plan 2.6.6, C1 / blocker S7).
//
// The plan is a function of UNTRUSTED repo content: a README, a file name or an
// AGENTS.md in the workspace can steer what it says. So two things are fixed
// here and are not up for convenience:
//
//   1. The card shows the FULL plan text, the concrete commands and target
//      paths, not the todo titles. The user approves what they can read.
//   2. The execution never lands in Bypass implicitly. The target mode is
//      resolved from the user's own visible choices and printed ON the button,
//      so "Approve and run (Ask)" is a promise about what happens next.
//
// It used to sit above the prompt box. It does not any more: the prompt window
// is the prompt window and shows nothing about plans (2026-08-22, fifth
// time of asking). Its home is the Tasks view of the right panel (4.0.0; until
// then the bottom of the Explorer column). Both rules above are untouched.

import { useState } from 'react'
import { ClipboardCheck, ChevronDown } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useCodexStore } from '../../stores/codexStore'
import { useGenerationStore } from '../../stores/generationStore'
import { resolveApproveTargetMode, CODEX_MODE_SHORT, CODEX_MODE_DESCRIPTIONS } from '../../lib/codex-mode'
import { CODEX_PLAN_APPROVED_INSTRUCTION } from '../../lib/codex-plan-prompt'

export function PlanApprovalBar({ onApprove }: { onApprove: (instruction: string) => void }) {
  const [expanded, setExpanded] = useState(true)
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const approval = useCodexStore((s) =>
    activeConversationId ? s.planApprovalByConversation[activeConversationId] : undefined,
  )
  const parked = useCodexStore((s) =>
    activeConversationId ? s.parkedModeByConversation[activeConversationId] : undefined,
  )
  const prePlan = useCodexStore((s) =>
    activeConversationId ? s.prePlanModeByConversation[activeConversationId] : undefined,
  )
  const chooseCodexMode = useCodexStore((s) => s.chooseCodexMode)
  const setPlanApproval = useCodexStore((s) => s.setPlanApproval)
  const generating = useGenerationStore((s) => s.generating)

  if (!activeConversationId || !approval) return null
  // A run is already going: the card would offer a second parallel send.
  if (generating[activeConversationId] === true) return null

  const target = resolveApproveTargetMode({ parked, previous: prePlan })

  const approve = () => {
    // Switch the conversation out of Plan mode FIRST, so the send that follows
    // resolves its knobs under the mode printed on the button.
    chooseCodexMode(activeConversationId, target, false)
    setPlanApproval(activeConversationId, null)
    onApprove(CODEX_PLAN_APPROVED_INSTRUCTION)
  }

  return (
    <div className="shrink-0 border-b border-gray-200 px-3 py-2 dark:border-white/[0.06]" data-testid="plan-approval-panel">
      <div className="flex items-center gap-1.5">
        <ClipboardCheck size={12} className="shrink-0 text-lu-accent" />
        <span className="t-control min-w-0 flex-1 truncate text-gray-800 dark:text-gray-200">Plan ready</span>
        <button
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          className="t-micro flex shrink-0 items-center gap-1 text-gray-500 transition-colors hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
        >
          <span>{expanded ? 'Hide the full plan' : 'Show the full plan'}</span>
          <ChevronDown size={12} className={`transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </div>
      {expanded && (
        <pre className="t-micro mt-1.5 max-h-[45vh] overflow-auto whitespace-pre-wrap break-words leading-relaxed text-gray-700 scrollbar-thin dark:text-gray-300">
          {approval.planText}
        </pre>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <button
          onClick={approve}
          title={`Runs the plan in ${CODEX_MODE_SHORT[target]} mode. ${CODEX_MODE_DESCRIPTIONS[target]}`}
          className="lu-control lu-primary"
        >
          {`Approve and run (${CODEX_MODE_SHORT[target]})`}
        </button>
        <button
          onClick={() => setPlanApproval(activeConversationId, null)}
          title="Dismiss the plan without running it"
          className="lu-control"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}
