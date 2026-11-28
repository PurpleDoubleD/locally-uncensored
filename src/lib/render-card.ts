/**
 * Is there a graphics card ComfyUI can render on? (A85, GitHub #276)
 *
 * The reporter's hardware list showed one entry, an Intel processor with
 * 32.0 GB, and nothing said that this meant Create would run on the processor
 * and that every model then has to fit into system memory. The integrated
 * graphics of a desktop processor shares that memory and has no PyTorch build
 * ComfyUI uses, so it is listed, but it is not a card to render on.
 */

export interface ListedGpu { vendor: string; name: string }

/** A card ComfyUI can render on: any NVIDIA card, an AMD card that is not
 *  the graphics part of a Ryzen processor, an Intel Arc card. */
export function isRenderCard(g: ListedGpu): boolean {
  const vendor = g.vendor.toLowerCase()
  const name = g.name.toLowerCase()
  if (vendor === 'nvidia') return true
  if (vendor === 'amd') return !/radeon(\(tm\))? graphics\s*$|vega \d+ graphics|radeon \d+m\b/.test(name)
  if (vendor === 'intel') return /\barc\b/.test(name)
  return false
}

/** The line under the list when no card was found, '' when one was. */
export function noRenderCardLine(gpus: readonly ListedGpu[]): string {
  if (gpus.some(isRenderCard)) return ''
  const found = gpus.length > 0 ? ` (only ${gpus.map((g) => g.name).join(', ')}, which shares the system memory)` : ''
  return `No graphics card LU can render on was found${found}. Create runs images and video on the processor: many times slower, and each model has to fit into system memory, where it takes about twice its file size. Local 3D needs a graphics card.`
}
