// The line under a finished result: what it is, in the few facts that are true
// of it.
//
// The box, 04.10.2026: a cutout read "512×512 · seed 697334996 · sd turbo".
// A cutout has no seed and never touched sd turbo; the line repeated the Image
// tab's picker. A tool that runs without the picker's model (Cutout, Enhance,
// Erase) says its size and, where it is known, the model the tool itself ran
// on, nothing else.
import type { GalleryItem } from '../../stores/createStore'
import { knownSeed } from './cloud-seed'
import { renderTimeText } from './render-time'

/** Runs that take no seed and no model from the picker. */
const TOOL_INTENTS: ReadonlySet<string> = new Set(['removebg', 'upscale', 'eraser'])

function prettyModel(file: string): string {
  return file.replace(/\.(safetensors|ckpt|pt)$/i, '').replace(/[_]+/g, ' ')
}

export function resultFacts(item: GalleryItem): string[] {
  // W122: how long it took, right after the size, where the entry knows it.
  const took = renderTimeText(item.renderMs)
  const time = took ? [took] : []
  if (item.type === 'audio') return [...time, prettyModel(item.model)]
  // A size or a seed nobody knows is left out, never written as 0.
  const size = item.width > 0 && item.height > 0 ? [`${item.width}×${item.height}`] : []
  if (item.intent && TOOL_INTENTS.has(item.intent)) {
    return [...size, ...time, ...(item.toolModel ? [item.toolModel] : [])]
  }
  const seed = knownSeed(item)
  return [...size, ...time, ...(seed !== undefined ? [`seed ${seed}`] : []), prettyModel(item.model)]
}
