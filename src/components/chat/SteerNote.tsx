import { UserText } from './ChatLookScope'

/**
 * A message the user wrote while the run was going, drawn where the run read
 * it (CA U2): the user's voice inside the agent's turn.
 *
 * It looks and sits like a user message (David, 02.12.2026: "viel zu weit
 * links"). The bubble and the text take the user bubble's classes, so a chat
 * look that colours user bubbles colours this one too. The note lives inside
 * the answer's column, which starts on the left; on a row marked
 * `lu-steer-host` (MessageBubble) index.css widens it to the right edge and
 * the widest width of a user message.
 */
export function SteerNote({ text }: { text: string }) {
  return (
    <div className="lu-steer-note flex justify-end py-1" data-testid="steer-note">
      <div className="lu-msg-user-bubble max-w-[80%] rounded-lg px-2.5 py-1.5 bg-gray-100 dark:bg-white/[0.06] border border-gray-200 dark:border-white/[0.08]">
        <div className="t-micro text-gray-500 dark:text-gray-400">You, during the run</div>
        <p className="lu-msg-text lu-msg-user-text text-[0.78rem] leading-relaxed text-gray-800 dark:text-gray-200 whitespace-pre-wrap wrap-anywhere"><UserText text={text} /></p>
      </div>
    </div>
  )
}
