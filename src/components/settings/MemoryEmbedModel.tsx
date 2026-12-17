import { useMemoryStore } from '../../stores/memoryStore'
import { useEmbedLane } from '../../hooks/useEmbedLane'
import { useOllamaEmbedders } from '../../hooks/useOllamaEmbedders'
import { DEFAULT_MEMORY_EMBED_MODEL } from '../../lib/memory-embed'

const selectCls =
  'max-w-[60%] px-1.5 py-0.5 rounded bg-transparent border border-gray-300 dark:border-white/8 text-[0.6rem] text-gray-700 dark:text-gray-300 focus:outline-none focus:border-white/20 [&>option]:bg-gray-900'

/**
 * GH #255: the embedding model memories are found with. Shown where Ollama
 * embeds; the LU Engine embeds with the model its server runs, so there is
 * nothing to choose. A change embeds every memory again (memoryStore).
 */
export function MemoryEmbedModel() {
  const model = useMemoryStore((s) => s.settings.embeddingModel ?? '')
  const updateMemorySettings = useMemoryStore((s) => s.updateMemorySettings)
  const lane = useEmbedLane(true)
  const onOllama = lane?.lane === 'ollama-local' || lane?.lane === 'ollama-remote'
  const embedders = useOllamaEmbedders(onOllama)
  if (!onOllama) return null
  // A stored model that is gone stays listed, so the choice never jumps by itself.
  const choices = [...new Set([...embedders, ...(model ? [model] : [])])]
    .filter((n) => n !== DEFAULT_MEMORY_EMBED_MODEL && n !== `${DEFAULT_MEMORY_EMBED_MODEL}:latest`)
  return (
    <div className="flex items-center justify-between gap-2 text-[0.6rem] text-gray-500 px-0.5" data-testid="memory-embed-model-row">
      <span title="Finds the memories that fit a question. Changing it reads every memory again.">Embedding model</span>
      <select
        value={model}
        onChange={(e) => updateMemorySettings({ embeddingModel: e.target.value })}
        className={selectCls}
        data-testid="memory-embed-model"
        aria-label="Embedding model for memories"
      >
        <option value="">{DEFAULT_MEMORY_EMBED_MODEL}</option>
        {choices.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </div>
  )
}
