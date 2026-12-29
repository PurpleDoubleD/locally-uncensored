/**
 * Another try after the graphics card ran out of memory (A188): the LU Engine
 * starts again and leaves 1 GB more of the card free. Rust remembers that for
 * the session (engine.rs, `remember_card_ran_out`); no setting is changed. The
 * chat keeps its context, layers move to the processor instead.
 */
import { useSettingsStore } from '../stores/settingsStore'
import { isMacOS, isMobile } from '../lib/device-kind'
import { bareBuiltinModelName, builtinModelMatches } from '../lib/builtin-model-identity'
import { isGraphicsMemoryError } from '../lib/graphics-memory'
import type { MessageError } from '../types/chat'
import { bundledEngineStatus, swapBundledModel } from './engine'
import { isManagedBuiltinSlot } from './builtin-ensure'
import { isOpenAISlotModel } from './providers/model-name'

/**
 * Whether the button is worth offering for this failure: only the LU Engine
 * can be started with more room, and a Mac or a phone puts no layers aside.
 */
export function moreRoomFor(err: unknown, model: string, how: NonNullable<MessageError['moreRoom']>): Pick<MessageError, 'moreRoom'> {
  if (!isGraphicsMemoryError(err) || isMacOS() || isMobile()) return {}
  if (!isOpenAISlotModel(model) || !isManagedBuiltinSlot()) return {}
  return { moreRoom: how }
}

/**
 * Start the engine again with more room. An engine that has unloaded in the
 * meantime, or holds another model, is left alone: the card is free of this
 * model then, and the next message loads it.
 */
export async function restartWithMoreRoom(model: string | undefined): Promise<void> {
  const status = await bundledEngineStatus()
  if (!status?.running || !status.model_path) return
  if (model && !builtinModelMatches(status.model_path, bareBuiltinModelName(model))) return
  const tuning = useSettingsStore.getState().settings.builtinEngine
  // The context the engine was asked for stays (an agent turn raises it).
  const asked = status.ctxRequested ?? 0
  await swapBundledModel(status.model_path, asked > tuning.ctx ? { ...tuning, ctx: asked } : tuning, { moreRoom: true })
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('lu-context-reloaded'))
}
