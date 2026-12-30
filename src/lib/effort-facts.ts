/**
 * Keeps the effort control of the chosen local model truthful.
 *
 * Which levels a local model has is not in any model list: Ollama says it per
 * model on /api/show, the LU Engine on /props once the model is loaded. So it
 * is asked for the model that is chosen, and written onto its row, which is
 * what the composer and every send path read.
 */
import { useEffect } from 'react'
import { showModel } from '../api/ollama'
import { getProviderIdFromModel } from '../api/providers'
import { useModelStore } from '../stores/modelStore'
import type { AIModel } from '../types/models'
import { isEngineModel, refreshEngineView } from './engine-view'
import { log } from './logger'
import { isThinkingCompatible } from './model-compatibility'
import {
  OLLAMA_NO_LEVELS_NOTE, ollamaEffortFromShow, ollamaEffortLevels, rememberedOllamaEffort, rememberOllamaEffort,
} from './ollama-effort'

/** Pure: what Ollama said about its rows, written onto them. */
export function applyOllamaEffort<T extends AIModel>(models: T[]): T[] {
  let changed = false
  const next = models.map((row) => {
    if (row.provider !== 'ollama') return row
    const effort = rememberedOllamaEffort(row.name)
    if (effort === undefined) return row
    const levels = effort ? ollamaEffortLevels(effort) : undefined
    const had = 'effortLevels' in row ? row.effortLevels : undefined
    const note = levels ? undefined : OLLAMA_NO_LEVELS_NOTE
    const hadNote = 'effortNote' in row ? row.effortNote : undefined
    if (levels?.join() === had?.join() && note === hadNote) return row
    changed = true
    return { ...row, effortLevels: levels, effortLocal: levels ? true : undefined, effortNote: note }
  })
  return changed ? next : models
}

async function learnOllamaEffort(model: string): Promise<void> {
  if (rememberedOllamaEffort(model) === undefined) {
    try {
      rememberOllamaEffort(model, ollamaEffortFromShow(await showModel(model)))
    } catch (e) {
      // No answer is no fact: the control stays as it is and is asked again
      // the next time the model is chosen.
      log.info('[effort] Ollama did not describe the model', { model, error: String(e) })
      return
    }
  }
  const store = useModelStore.getState()
  const next = applyOllamaEffort(store.models)
  if (next !== store.models) store.setModels(next)
}

/** Mounted by the composer: asks once per chosen model. */
export function useEffortFacts(activeModel: string | null | undefined): void {
  const listed = useModelStore((s) => s.models.some((m) => m.name === activeModel))
  useEffect(() => {
    if (!activeModel || !listed) return
    if (getProviderIdFromModel(activeModel) === 'ollama') {
      const row = useModelStore.getState().models.find((m) => m.name === activeModel)
      const thinks = (row && 'thinkMode' in row && row.thinkMode === 'toggle') || isThinkingCompatible(activeModel)
      if (thinks) void learnOllamaEffort(activeModel)
      return
    }
    if (!isEngineModel(activeModel)) return
    const ask = () => void refreshEngineView()
    ask()
    // Fired after every start or swap of the engine (api/builtin-ensure.ts).
    window.addEventListener('lu-context-reloaded', ask)
    return () => window.removeEventListener('lu-context-reloaded', ask)
  }, [activeModel, listed])
}
