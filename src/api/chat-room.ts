/**
 * Room for a chat model that Ollama or LM Studio is about to load (3.1.4).
 *
 * The two local providers call this right before a request goes out. The
 * rule itself is lib/vram-room (`makeRoomForChat`): nothing happens unless
 * the model is not loaded yet and would not fit into what is free.
 */
import { isTauri, isOllamaLocal } from './backend'
import { listModels, readRunningModels } from './ollama'
import { readLoadedLmStudioModels } from './lmstudio'
import { makeRoom, makeRoomForChat, readCard, vramJugglingOff, type ChatRoomDeps } from '../lib/vram-room'

const shared = {
  read: readCard,
  free: (keep: Parameters<ChatRoomDeps['free']>[0]) => makeRoom({ comfyui: true, lmstudio: true, keep }),
  never: vramJugglingOff,
}

/** Before a chat with an Ollama model on this machine. Never throws. */
export function makeRoomForOllamaChat(model: string): Promise<unknown> {
  return makeRoomForChat('ollama', model, {
    ...shared,
    canFree: () => isTauri() && isOllamaLocal(),
    loaded: () => readRunningModels(),
    sizeOf: async (name) => {
      const models = await listModels().catch(() => [])
      const norm = (s: string) => s.toLowerCase().replace(/:latest$/, '')
      return models.find((m) => norm(m.name) === norm(name))?.size ?? null
    },
  })
}

/**
 * LM Studio does not say how much graphics memory a model takes, so the size
 * is read from the parameter count in its id ("…-7b…", about 0.75 GB per
 * billion at Q4). No count in the id: nothing is known and nothing is freed.
 */
export function lmStudioModelBytes(id: string): number | null {
  const m = id.toLowerCase().match(/(\d+(?:\.\d+)?)\s*b\b/)
  const params = m ? parseFloat(m[1]) : NaN
  return Number.isFinite(params) && params > 0 ? Math.round(params * 0.75 * 1e9) : null
}

/** Before a chat with a model of the LM Studio on this machine. Never throws. */
export function makeRoomForLmStudioChat(model: string): Promise<unknown> {
  return makeRoomForChat('lmstudio', model, {
    ...shared,
    canFree: () => isTauri(),
    loaded: () => readLoadedLmStudioModels(),
    sizeOf: async (id) => lmStudioModelBytes(id),
  })
}
