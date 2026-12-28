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
// time of asking). Its home is the top of the right panel (4.0.0; until then
// the bottom of the Explorer column). Both rules above are untouched.

import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useCodexStore } from '../../stores/codexStore'
import { useGenerationStore } from '../../stores/generationStore'
import { resolveApproveTargetMode, CODEX_MODE_SHORT, CODEX_MODE_DESCRIPTIONS } from '../../lib/codex-mode'
import { CODEX_PLAN_APPROVED_INSTRUCTION } from '../../lib/codex-plan-prompt'
import { NAME, NOTE, ROW_TEXT, TITLE } from '../panel/parts'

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
    <div className="pb-4" data-testid="plan-approval-panel">
      <div className="lu-pane sticky top-0 z-20 flex min-h-10 flex-wrap items-center gap-1 pl-3.5 pr-2">
        <span className="mr-1 h-1.5 w-1.5 shrink-0 rounded-full bg-lu-accent-edge dark:bg-lu-accent" />
        <button
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          title={expanded ? 'Hide the full plan' : 'Show the full plan'}
          className="flex min-w-0 flex-1 items-center gap-1 self-stretch text-left"
        >
          <span className={`t-control truncate py-1 ${TITLE}`}>Plan ready</span>
          <ChevronDown size={12} className={`shrink-0 transition-transform ${NOTE} ${expanded ? '' : '-rotate-90'}`} />
        </button>
        <button
          onClick={() => setPlanApproval(activeConversationId, null)}
          title="Dismiss the plan without running it"
          className="lu-control"
        >
          Dismiss
        </button>
        <button
          onClick={approve}
          title={`Runs the plan in ${CODEX_MODE_SHORT[target]} mode. ${CODEX_MODE_DESCRIPTIONS[target]}`}
          className="lu-control lu-primary"
        >
          {`Approve and run (${CODEX_MODE_SHORT[target]})`}
        </button>
      </div>
      {expanded && (
        <pre className={`t-control max-h-[45vh] select-text overflow-auto whitespace-pre-wrap break-words px-3.5 pt-1 font-sans scrollbar-thin ${NAME}`}>
          <span className={ROW_TEXT}>{approval.planText}</span>
        </pre>
      )}
    </div>
  )
}
