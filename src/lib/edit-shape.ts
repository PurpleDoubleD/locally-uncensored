/**
 * The output shape of a Qwen-Image 2.1 or MiniMax H3 Image edit on ComfyUI
 * (C75, GH #313).
 *
 * - 'source', "Like the picture": the pixel count of the size fields in the
 *   shape of the picture. Either side can end up above the fields.
 * - 'canvas', "Custom size": exactly the size fields, on the model's grid.
 * - 'input', "Picture size": the picture's own size, made smaller to fit
 *   inside the size fields when it is bigger. Never larger than the picture.
 * - 'fit', "Scale up": the picture's shape, as large as fits inside the size
 *   fields, so one side always reaches its field.
 *
 * 'input' and 'fit' run as "Custom size" with the size worked out here: the
 * whole picture is the reference and the canvas has its shape, so nothing is
 * cut and nothing is stretched.
 */
import { latentDownscale } from '../api/hires-fix'

export type EditShape = 'source' | 'canvas' | 'input' | 'fit'

export const EDIT_SHAPES: readonly EditShape[] = ['source', 'canvas', 'input', 'fit']

/** Anything stored that is not a known shape is the default. */
export function asEditShape(value: unknown): EditShape {
  return EDIT_SHAPES.includes(value as EditShape) ? (value as EditShape) : 'source'
}

/** The grid the canvas of an edit lands on (the node's own). */
export function editGrid(modelType: string | undefined): number {
  return latentDownscale(modelType)
}

/** "Custom size": the fields on the grid the graph builds the canvas at. */
export function customEditCanvas(width: number, height: number, modelType: string | undefined): { width: number; height: number } {
  const grid = editGrid(modelType)
  const snap = (v: number) => Math.max(grid, Math.round((Number.isFinite(v) && v > 0 ? v : 1024) / grid) * grid)
  return { width: snap(width), height: snap(height) }
}

/**
 * The canvas of a 'input' or 'fit' edit: the picture's shape inside the box
 * of the size fields, on the grid, never above a field. Null for the other
 * shapes or without a picture size.
 */
export function boxedEditCanvas(
  shape: EditShape,
  source: { width: number; height: number } | null | undefined,
  width: number,
  height: number,
  modelType: string | undefined,
): { width: number; height: number } | null {
  if (shape !== 'input' && shape !== 'fit') return null
  if (!source || !(source.width > 0) || !(source.height > 0)) return null
  const grid = editGrid(modelType)
  const box = customEditCanvas(width, height, modelType)
  const toBox = Math.min(box.width / source.width, box.height / source.height)
  const scale = shape === 'fit' ? toBox : Math.min(1, toBox)
  const side = (v: number, limit: number) => Math.min(limit, Math.max(grid, Math.round(v / grid) * grid))
  return { width: side(source.width * scale, box.width), height: side(source.height * scale, box.height) }
}
