import { qwenEditResolution } from '../api/dynamic-workflow'
import { isQwenImageEditModel } from './edit-references'
import { boxedEditCanvas, customEditCanvas, type EditShape } from './edit-shape'
import { editCanvas } from './image-engines'
import type { ImageRef } from './image-ref'

/**
 * The canvas a local ComfyUI Edit comes out at, before Native HiRes scales
 * it. In Create the sliders are the canvas; in Edit the source picture is:
 *
 * - Qwen-Image 2.1 edits on the pixel budget of the sliders, in the shape of
 *   the source (TextEncodeQwenImage21 `resolution`, as `editCanvas` mirrors).
 * - Qwen-Image-Edit 2509/2511 goes through FluxKontextImageScale, which picks
 *   the trained size closest to the source, about one megapixel.
 * - FLUX.3 scales the source to one megapixel (ReferenceMultiLatent), and its
 *   autoencoder crops to its grid of 16.
 * - Every other edit encodes the source as it is (VAEEncode).
 *
 * An estimate for the size line and the 4096 limit: the HiRes node itself
 * scales whatever latent the first pass made (LatentUpscaleBy, api/hires-fix).
 */
export function editHiresBase(opts: {
  source: Pick<ImageRef, 'width' | 'height'> | null | undefined
  width: number
  height: number
  modelType?: string
  modelName?: string
  /** C75, GH #313: the output shape the user picked (lib/edit-shape). */
  editShape?: EditShape
}): { width: number; height: number } | null {
  const { source, width, height, modelType, modelName } = opts
  if (!source || !(source.width > 0) || !(source.height > 0)) return null
  // MiniMax H3 Image edits the same way (3.1.3): the pixels of the fields in
  // the shape of the source, or ("Custom size") the fields' shape.
  if (modelType === 'qwenimage' || modelType === 'minimaxh3image') {
    // "Custom size": the canvas is the fields on the node's grid, as the
    // graph builds it; the whole source is the reference (3.1.3). GH #313:
    // until 3.1.9 this line ran the fields through the pixel budget of
    // "Like the picture" and named 1376x768 for a 1360x768 canvas.
    if (opts.editShape === 'canvas') return customEditCanvas(width, height, modelType)
    const boxed = boxedEditCanvas(opts.editShape ?? 'source', source, width, height, modelType)
    if (boxed) return boxed
    return editCanvas(qwenEditResolution(width, height), source)
  }
  if (modelType === 'qwenimage1' && modelName && isQwenImageEditModel(modelName)) return editCanvas(1024, source)
  if (modelType === 'flux3') {
    const scale = Math.sqrt((1024 * 1024) / (source.width * source.height))
    const side = (v: number) => Math.max(16, Math.floor(Math.round(v * scale) / 16) * 16)
    return { width: side(source.width), height: side(source.height) }
  }
  return { width: source.width, height: source.height }
}
