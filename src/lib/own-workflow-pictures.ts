// W74 (Discord feature-requests, 27.11.2026): Animate's further pictures go
// into a workflow of the user's own. The first LoadImage takes the picture on
// the Stage (workflows.ts, inputImage); every further LoadImage of the graph
// is Picture 2, 3 … in the order the graph numbers its nodes.
import { apiNodes, type ComfyApiGraph } from '../types/comfy-graph'

/** Most further pictures an own workflow takes, as Animate's strip shows. */
export const OWN_WORKFLOW_MAX_PICTURES = 8

const byNumber = (a: string, b: string) => {
  const na = Number(a)
  const nb = Number(b)
  return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b)
}

/** The LoadImage nodes after the one that takes the Stage picture. */
export function ownWorkflowPictureNodes(wf: ComfyApiGraph, primaryId?: string): string[] {
  const loaders = apiNodes(wf).filter(([, n]) => n.class_type === 'LoadImage').map(([id]) => id).sort(byNumber)
  const first = primaryId && loaders.includes(primaryId) ? primaryId : loaders[0]
  return loaders.filter((id) => id !== first).slice(0, OWN_WORKFLOW_MAX_PICTURES)
}

/** How many further pictures this own workflow takes. */
export function ownWorkflowPictureSlots(wf: ComfyApiGraph | null | undefined, primaryId?: string): number {
  return wf ? ownWorkflowPictureNodes(wf, primaryId).length : 0
}
