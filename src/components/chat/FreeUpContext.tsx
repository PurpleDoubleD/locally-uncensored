// W134 (GH #380): the ways to free up context, where a person looks when the
// context fills: under the breakdown in the context menu next to the counter.
// Rows like the window sizes above them, no box of their own. "Compact" puts
// the command into the composer, so the person sees it and may add a focus;
// "Clear chat" empties the chat after a second click (lib/clear-chat.ts).
import { useState } from 'react'
import { useChatStore } from '../../stores/chatStore'
import { useComposerFillStore } from '../../stores/composerFillStore'
import { useGenerationStore } from '../../stores/generationStore'
import { clearChat } from '../../lib/clear-chat'

interface Props {
  rowCls: (selected: boolean) => string
  onDone: () => void
}

export function FreeUpContext({ rowCls, onDone }: Props) {
  const id = useChatStore((s) => s.activeConversationId)
  const busy = useGenerationStore((s) => (id ? !!s.generating[id] : false))
  const [sure, setSure] = useState(false)
  if (!id) return null
  return (
    <div data-testid="free-up-context" className="flex flex-col gap-0.5">
      <div className="px-2 pt-1 t-label text-gray-400">Free up context</div>
      <button
        type="button"
        disabled={busy}
        onClick={() => { useComposerFillStore.getState().put('/compact'); onDone() }}
        className={rowCls(false) + ' disabled:opacity-40'}
        title="Puts /compact into the message box: older turns become a summary. Add what the summary should keep, then send."
      >
        <span>Compact older turns</span>
        <span className="text-gray-400">/compact</span>
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          if (!sure) { setSure(true); return }
          if (clearChat(id)) onDone()
          setSure(false)
        }}
        onMouseLeave={() => setSure(false)}
        className={rowCls(false) + (sure ? ' !text-red-500' : '') + ' disabled:opacity-40'}
        title="Removes every message of this chat. Model, persona and settings stay."
      >
        <span>{sure ? 'Click again to clear' : 'Clear chat'}</span>
        <span className="text-gray-400">/clear</span>
      </button>
      <div className="px-2 pb-0.5 t-micro text-gray-400 leading-snug max-w-[220px]">
        One message: hover it and use the bin, or right-click it.
      </div>
    </div>
  )
}
