// Which of ComfyUI's nodes cut a picture out of its background (GH #436).
//
// ComfyUI-RMBG first, as before. Without that pack, ComfyUI's own nodes with
// the BiRefNet file local 3D uses: no node pack, so nothing in ComfyUI's
// Python environment changes. The pack's requirements hold protobuf under 6,
// which takes a newer one back a major version for everything that shares it.

import { readComboOptions } from '../api/comfyui-enum'
import { TRELLIS2_FILES } from '../api/model-bundles'

/** What the graph without ComfyUI-RMBG runs on. */
export const CORE_CUTOUT_NODES = ['LoadBackgroundRemovalModel', 'RemoveBackground', 'InvertMask', 'JoinImageWithAlpha']

export type CutoutWay =
  | { kind: 'rmbg' }
  /** `model`: the BiRefNet file as ComfyUI lists it, null when it is not there yet. */
  | { kind: 'core'; model: string | null }
  | { kind: 'none' }

export function cutoutWay(nodes: Readonly<Record<string, unknown>>): CutoutWay {
  if ('RMBG' in nodes) return { kind: 'rmbg' }
  if (!CORE_CUTOUT_NODES.every((n) => n in nodes)) return { kind: 'none' }
  const loader = nodes.LoadBackgroundRemovalModel as { input?: { required?: Record<string, unknown> } } | undefined
  const files = readComboOptions(loader?.input?.required?.bg_removal_name) ?? []
  // The file LU downloads and nothing else: ComfyUI's loader reads one
  // BiRefNet layout and refuses the lite ones.
  return { kind: 'core', model: files.find((f) => f.split(/[\\/]/).pop() === TRELLIS2_FILES.cutout) ?? null }
}

/** Can this ComfyUI cut out a picture right now. */
export function cutoutReady(nodes: Readonly<Record<string, unknown>>): boolean {
  const way = cutoutWay(nodes)
  return way.kind === 'rmbg' || (way.kind === 'core' && way.model !== null)
}
