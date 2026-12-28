import { PanelRight } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { panelCovers, usePanelOpen, useSidePanelStore } from '../../stores/sidePanelStore'
import { useUIStore } from '../../stores/uiStore'
import { shortcutKeys } from '../../hooks/useKeyboardShortcuts'
import { marksInWords, usePanelMarks } from './marks'
import { useT } from '../../i18n'

/**
 * The switch of the right panel, at the right end of the header like the
 * switch of the chat list is at its left end. It never moves, and a folded
 * panel takes no room beside the conversation: what waits, runs or failed is
 * said here, in words when it is a question. In a plain chat it is only there
 * once the panel has something to show.
 */
export function PanelToggle() {
  const tr = useT()
  const mounted = useSidePanelStore((s) => s.mounted)
  const toggle = useSidePanelStore((s) => s.toggle)
  const conversationId = useChatStore((s) => s.activeConversationId)
  const open = usePanelOpen(conversationId)
  const marks = usePanelMarks(conversationId)
  // The panel would lie over the question the chat asks (SidePanel.tsx).
  const held = useUIStore((s) => panelCovers(s.viewportWidth)) && !!mounted?.asked && !open
  if (!mounted || (!mounted.filled && !open)) return null

  const words = open ? '' : marksInWords(marks)
  const busy = marks.running + marks.elsewhere
  const label = held ? tr('panel.askedFirst') : open ? tr('panel.hide') : tr('panel.show')
  const ask = !open && marks.waiting > 0
  return (
    <button
      type="button"
      onClick={() => toggle(conversationId)}
      aria-disabled={held || undefined}
      // Enter here is about the panel: a command that waits for a yes in the
      // conversation listens to the whole window (SidePanel.tsx, onKeyDown).
      onKeyDown={(e) => { if (e.key === 'Enter') e.stopPropagation() }}
      aria-pressed={open}
      aria-label={[label, words].filter(Boolean).join(': ')}
      title={`${words ? `${words}. ` : ''}${label}${held ? '' : ` (${shortcutKeys('toggle-panel')})`}`}
      data-testid="panel-toggle"
      className={`flex h-6 items-center gap-1.5 rounded-md p-1 transition-colors aria-disabled:opacity-40 ${
        ask
          ? 'bg-lu-accent/15 px-1.5 text-lu-accent-ink hover:bg-lu-accent/25 dark:text-lu-accent'
          : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800 dark:hover:bg-white/5 dark:hover:text-gray-200'
      }`}
    >
      {ask ? (
        <span className="t-control whitespace-nowrap" data-testid="panel-mark" data-tone="ask">{tr('panel.waitingShort', { n: marks.waiting })}</span>
      ) : !open && busy > 0 ? (
        <span className="t-mono flex items-center gap-1" data-testid="panel-mark" data-tone="busy">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400" />{busy}
        </span>
      ) : !open && marks.failed > 0 ? (
        <span className="t-mono text-red-600 dark:text-red-400" data-testid="panel-mark" data-tone="failed">{marks.failed}</span>
      ) : !open && marks.shell ? (
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400" data-testid="panel-mark" data-tone="shell" />
      ) : null}
      <PanelRight size={15} className="shrink-0" />
    </button>
  )
}
