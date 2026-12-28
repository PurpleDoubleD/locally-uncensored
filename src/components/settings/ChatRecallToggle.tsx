import { useEffect, useState } from 'react'
import { useSettingsStore } from '../../stores/settingsStore'
import { useRAGStore } from '../../stores/ragStore'
import { useEmbedLane } from '../../hooks/useEmbedLane'
import { laneIsOnThisMachine } from '../../api/embed-availability'
import { InlineToggle } from './InlineToggle'
import { SettingRow } from './SettingRow'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { RECALL_DEPTH_CHOICES, RECALL_PIECE_CHOICES } from '../../lib/chat-recall-choices'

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
    <div className="set-group" data-testid="chat-recall-setting" data-usable={usable ? 'yes' : 'no'}>
      <InlineToggle
        label="Recall older messages"
        enabled={on && usable}
        onChange={() => { if (usable || on) updateSettings({ chatRecall: !on }) }}
        hint={<>
          Older messages a compaction or the context limit leaves out are indexed on this computer. With each new message, the few that relate to it most are sent along word for word, so their details are not lost.
          {why && <span className={`block ${HINWEIS_TEXT.ruhig}`}>{why}</span>}
        </>}
      />
      {on && usable && (
        <div className="set-group pl-4" data-testid="chat-recall-options">
          <SettingRow label="Depth" htmlFor="chat-recall-depth" hint="How many older pieces one message may bring back.">
            <select id="chat-recall-depth" value={depth} onChange={(e) => updateSettings({ chatRecallDepth: Number(e.target.value) })} className="set-field" data-testid="chat-recall-depth">
              {RECALL_DEPTH_CHOICES.map((n) => <option key={n} value={n}>{n} pieces</option>)}
            </select>
          </SettingRow>
          <SettingRow label="Piece size" htmlFor="chat-recall-piece" hint="Long messages are indexed in pieces of this size.">
            <select id="chat-recall-piece" value={pieceChars} onChange={(e) => updateSettings({ chatRecallPieceChars: Number(e.target.value) })} className="set-field" data-testid="chat-recall-piece">
              {RECALL_PIECE_CHOICES.map((n) => <option key={n} value={n}>{n} characters</option>)}
            </select>
          </SettingRow>
          {onOllama && (
            <SettingRow label="Embedding model" htmlFor="chat-recall-model">
              <select id="chat-recall-model" value={model} onChange={(e) => updateSettings({ chatRecallEmbeddingModel: e.target.value })} className="set-field" data-testid="chat-recall-model">
                <option value="">{docModel} (as Document Chat)</option>
                {modelChoices.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </SettingRow>
          )}
        </div>
      )}
    </div>
  )
}
