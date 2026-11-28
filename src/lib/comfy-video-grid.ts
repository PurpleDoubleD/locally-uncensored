// W58 (Discord feature-requests, 23./25.11.2026): Animate with a size and a
// length of the user's own. ComfyUI's video nodes take them on a grid of their
// own (ComfyUI 0.44, comfy_extras/nodes_wan.py: WanImageToVideo and
// WanFirstLastFrameToVideo width and height in steps of 16, length in steps
// of 4 from 1; nodes_hunyuan.py EmptyHunyuanLatentVideo the same). A value
// off that grid was quietly made into another one by the node. LU puts it on
// the nearest value of the grid itself and says so.
import type { ModelType } from '../api/comfyui'

export interface ComfyVideoGrid {
  /** Width and height go in steps of this many pixels. */
  side: number
  /** The length is 1 + a multiple of this. */
  frameStep: number
}

const GRIDS: Partial<Record<ModelType, ComfyVideoGrid>> = {
  wan: { side: 16, frameStep: 4 },
  hunyuan: { side: 16, frameStep: 4 },
}

/** The grid of the family's ComfyUI video nodes, or null where LU's own
 *  builder of that family already snaps (MiniMax H3, LTX 2.5, Wan 2.2 TI2V). */
export function comfyVideoGrid(type: ModelType | string | undefined): ComfyVideoGrid | null {
  return (type && GRIDS[type as ModelType]) || null
}

/** A side on the grid: the nearest step, at least one step. */
export function onSideGrid(side: number, grid: ComfyVideoGrid): number {
  return Math.max(grid.side, Math.round(side / grid.side) * grid.side)
}

/** A length on the grid: the nearest 1 + k x step, at least 1. */
export function onFrameGrid(frames: number, grid: ComfyVideoGrid): number {
  return Math.max(1, 1 + Math.round((frames - 1) / grid.frameStep) * grid.frameStep)
}

/** The run's size and length on the grid. */
export function onComfyVideoGrid<T extends { width: number; height: number; frames?: number }>(params: T, type: ModelType | string | undefined): T {
  const grid = comfyVideoGrid(type)
  if (!grid || typeof params.frames !== 'number') return params
  return { ...params, width: onSideGrid(params.width, grid), height: onSideGrid(params.height, grid), frames: onFrameGrid(params.frames, grid) }
}

/** The line Create shows when the values set are not the ones that run, or null. */
export function comfyVideoGridLine(width: number, height: number, frames: number, type: ModelType | string | undefined, family: string): string | null {
  const grid = comfyVideoGrid(type)
  if (!grid) return null
  const w = onSideGrid(width, grid)
  const h = onSideGrid(height, grid)
  const f = onFrameGrid(frames, grid)
  if (w === width && h === height && f === frames) return null
  return `Runs at ${w}×${h} px and ${f} frames. ComfyUI takes ${family} in steps of ${grid.side} px and ${grid.frameStep} frames.`
}
