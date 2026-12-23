import { useEffect, useState } from 'react'
import { useSettingsStore } from '../../stores/settingsStore'
import { useRAGStore } from '../../stores/ragStore'
import { useEmbedLane } from '../../hooks/useEmbedLane'
import { laneIsOnThisMachine } from '../../api/embed-availability'
import { InlineToggle, ROW_LABEL } from './InlineToggle'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { RECALL_DEPTH_CHOICES, RECALL_PIECE_CHOICES } from '../../lib/chat-recall-choices'

const selectCls =
  'px-1.5 py-0.5 rounded bg-transparent border border-gray-300 dark:border-white/8 text-[0.65rem] text-gray-700 dark:text-gray-300 focus:outline-none focus:border-white/20 [&>option]:bg-gray-900'

/** Names of Ollama models that embed rather than chat. */
const EMBEDDER_RE = /embed|bge|minilm|arctic|gte|e5-/i

/** GH #205: the Ollama embedding models on this computer, for the model choice. */
function useOllamaEmbedders(active: boolean): string[] {
  const [names, setNames] = useState<string[]>([])
  useEffect(() => {
    if (!active) return
    let alive = true
    void import('../../api/ollama')
      .then(({ listModels }) => listModels())
      .then((models) => { if (alive) setNames(models.map((m) => m.name).filter((n) => EMBEDDER_RE.test(n))) })
      .catch(() => { if (alive) setNames([]) })
    return () => { alive = false }
  }, [active])
  return names
}

/**
 * B33: the switch for recall in long chats, under Auto-compact. Off by
 * default. Without a local embedder it cannot be switched on and says why;
 * a stored "on" then simply does nothing (the runner asks the lane again).
 * GH #205: while on, depth, piece size and (on an Ollama here) the
 * embedding model can be set.
 */
export function ChatRecallToggle() {
  const on = useSettingsStore((s) => s.settings.chatRecall === true)
  const depth = useSettingsStore((s) => s.settings.chatRecallDepth ?? 4)
  const pieceChars = useSettingsStore((s) => s.settings.chatRecallPieceChars ?? 1200)
  const model = useSettingsStore((s) => s.settings.chatRecallEmbeddingModel ?? '')
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  const docModel = useRAGStore((s) => s.embeddingModel)
  const lane = useEmbedLane(true)
  const usable = lane !== null && laneIsOnThisMachine(lane.lane)
  const onOllama = on && usable && lane?.lane === 'ollama-local'
  const embedders = useOllamaEmbedders(onOllama)
  const why = lane === null
    ? 'Checking for a local embedding model…'
    : lane.lane === 'ollama-remote'
      ? 'Your Ollama runs on another computer. Recall only runs on this one, so it stays off.'
      : lane.lane === 'none'
        ? 'Needs a local embedding model (nomic-embed-text). Install it from Document Chat.'
        : ''
  // A stored model that is gone stays listed, so the choice never jumps by itself.
  const modelChoices = [...new Set([...embedders, ...(model ? [model] : [])])].filter((n) => n !== docModel)

  return (
    <div data-testid="chat-recall-setting" data-usable={usable ? 'yes' : 'no'}>
      <InlineToggle
        label="Recall older messages"
        enabled={on && usable}
        onChange={() => { if (usable || on) updateSettings({ chatRecall: !on }) }}
      />
      <div className="t-micro text-gray-500 dark:text-gray-500 leading-relaxed pt-0.5">
        Older messages a compaction or the context limit leaves out are indexed on this computer. With each new message, the few that relate to it most are sent along word for word, so their details are not lost.
        {why && <span className={`block pt-0.5 ${HINWEIS_TEXT.ruhig}`}>{why}</span>}
      </div>
      {on && usable && (
        <div className="space-y-1 pt-1.5" data-testid="chat-recall-options">
          <div className="flex items-center justify-between">
            <span className={ROW_LABEL} title="How many older pieces one message may bring back">Depth</span>
            <select value={depth} onChange={(e) => updateSettings({ chatRecallDepth: Number(e.target.value) })} className={selectCls} data-testid="chat-recall-depth">
              {RECALL_DEPTH_CHOICES.map((n) => <option key={n} value={n}>{n} pieces</option>)}
            </select>
          </div>
          <div className="flex items-center justify-between">
            <span className={ROW_LABEL} title="Long messages are indexed in pieces of this size">Piece size</span>
            <select value={pieceChars} onChange={(e) => updateSettings({ chatRecallPieceChars: Number(e.target.value) })} className={selectCls} data-testid="chat-recall-piece">
              {RECALL_PIECE_CHOICES.map((n) => <option key={n} value={n}>{n} characters</option>)}
            </select>
          </div>
          {onOllama && (
            <div className="flex items-center justify-between">
              <span className={ROW_LABEL}>Embedding model</span>
              <select value={model} onChange={(e) => updateSettings({ chatRecallEmbeddingModel: e.target.value })} className={selectCls} data-testid="chat-recall-model">
                <option value="">{docModel} (as Document Chat)</option>
                {modelChoices.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
