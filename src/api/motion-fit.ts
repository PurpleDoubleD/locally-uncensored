// Motion with Wan 2.2 Animate: the character picture is fitted to the person
// in the driving video before the run (GitHub #453).
//
// DWPreprocessor hands out the points it draws (`ui.openpose_json`), so no
// other node and no other model is needed. The measuring graph is cut out of
// the run's own graph, node for node: ComfyUI keeps results by the inputs of a
// node, so the run that follows takes the skeleton from memory instead of
// drawing it again. What is really added is one look at one picture.

import type { ComfyApiGraph } from '../types/comfy-graph'
import { apiNodes, isComfyLinkRef, linkTarget, nodeInput } from '../types/comfy-graph'
import { isRecord } from '../types/json-guards'
import { abandonPrompt, getHistory, promptQueueState, submitWorkflow, uploadMediaFile } from './comfyui'
import { motionFitLine, parsePose, planMotionFit } from '../lib/render/motion-fit'
import { drawFittedPicture } from '../lib/render/motion-fit-picture'

const POLL_MS = 1500
/** The first run fetches the DWPose files and reads the clip on the processor. */
export const MOTION_MEASURE_TIMEOUT_MS = 30 * 60_000

interface Parts {
  condId: string
  /** DWPose over the driving video. */
  poseId: string
  /** LoadImage of the character. */
  pictureId: string
  width: number
  height: number
}

/** The nodes of LU's own Animate graph this works on, null for any other graph. */
function animateParts(graph: ComfyApiGraph): Parts | null {
  const found = apiNodes(graph).find(([, n]) => n.class_type === 'WanAnimateToVideo')
  if (!found) return null
  const [condId, cond] = found
  const poseId = linkTarget(nodeInput(cond, 'pose_video'))
  const scaleId = linkTarget(nodeInput(cond, 'reference_image'))
  const pictureId = scaleId && linkTarget(nodeInput(graph[scaleId], 'image'))
  const { width, height } = cond.inputs as { width?: unknown; height?: unknown }
  if (!poseId || !pictureId || graph[poseId]?.class_type !== 'DWPreprocessor' || graph[pictureId]?.class_type !== 'LoadImage') return null
  if (typeof width !== 'number' || typeof height !== 'number') return null
  return { condId, poseId, pictureId, width, height }
}

const FIGURE = 'figure'

/** The graph that only measures: the pose pass of the run with all it hangs
 *  on, and the same pass over the character picture. */
export function motionMeasureGraph(graph: ComfyApiGraph): ComfyApiGraph | null {
  const parts = animateParts(graph)
  if (!parts) return null
  const out: ComfyApiGraph = {}
  const take = (id: string) => {
    if (out[id] || !graph[id]) return
    out[id] = graph[id]
    for (const v of Object.values(graph[id].inputs ?? {})) if (isComfyLinkRef(v)) take(String(v[0]))
  }
  take(parts.poseId)
  take(parts.pictureId)
  out[FIGURE] = { ...graph[parts.poseId], inputs: { ...graph[parts.poseId].inputs, image: [parts.pictureId, 0] } }
  // ComfyUI runs a graph for its output nodes only. PreviewAny on the drawn
  // picture writes a few words and no file.
  out['figure-end'] = { class_type: 'PreviewAny', inputs: { source: [FIGURE, 0] } }
  out['pose-end'] = { class_type: 'PreviewAny', inputs: { source: [parts.poseId, 0] } }
  return out
}

/** The run's graph with the fitted picture in place of the original. */
export function withMotionFit(graph: ComfyApiGraph, picture: string, wholeSkeleton: boolean): ComfyApiGraph {
  const parts = animateParts(graph)
  if (!parts) return graph
  const { condId, poseId, pictureId, width, height } = parts
  const out: ComfyApiGraph = {
    ...graph,
    [pictureId]: { ...graph[pictureId], inputs: { ...graph[pictureId].inputs, image: picture } },
  }
  if (wholeSkeleton) {
    // WanAnimateToVideo fills its frame with the pose and cuts what is over.
    out['whole-pose'] = {
      class_type: 'ResizeAndPadImage',
      inputs: { image: [poseId, 0], target_width: width, target_height: height, padding_color: 'black', interpolation: 'area' },
    }
    out[condId] = { ...graph[condId], inputs: { ...graph[condId].inputs, pose_video: ['whole-pose', 0] } }
  }
  return out
}

function poseOf(outputs: unknown, id: string) {
  const node = isRecord(outputs) ? outputs[id] : undefined
  const json = isRecord(node) ? node.openpose_json : undefined
  return parsePose(Array.isArray(json) ? json[0] : undefined)
}

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(done, ms)
  function done() {
    clearTimeout(timer)
    signal?.removeEventListener('abort', done)
    resolve()
  }
  signal?.addEventListener('abort', done)
})

/** Runs the measuring graph. Null when it did not finish. */
async function measure(graph: ComfyApiGraph, clientId?: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  let promptId: string | null = await submitWorkflow(graph, clientId)
  const deadline = Date.now() + MOTION_MEASURE_TIMEOUT_MS
  let gone = 0
  try {
    while (!signal?.aborted && Date.now() < deadline) {
      const entry = await getHistory(promptId)
      const status = entry?.status?.status_str
      if (status === 'success' || status === 'error') {
        promptId = null
        return status === 'success' ? entry?.outputs ?? null : null
      }
      // A ComfyUI that was restarted knows nothing of the job any more.
      gone = !entry && await promptQueueState(promptId) === 'gone' ? gone + 1 : 0
      if (gone >= 3) {
        promptId = null
        return null
      }
      await wait(POLL_MS, signal)
    }
    return null
  } finally {
    if (promptId) await abandonPrompt(promptId).catch(() => {})
  }
}

export const MOTION_FIT_FAILED = 'The size of your character could not be matched to the video.'

/**
 * Measures, fits and returns the graph to run, with the line for the user.
 * Never throws: when anything goes wrong the run goes on with the picture as
 * it is and the line says so. Cancel is the caller's to notice on its signal.
 */
export async function fitMotionPicture(
  graph: ComfyApiGraph,
  picture: () => Promise<Blob>,
  opts: { clientId?: string; signal?: AbortSignal } = {},
): Promise<{ graph: ComfyApiGraph; line: string | null }> {
  const parts = animateParts(graph)
  const measuring = motionMeasureGraph(graph)
  if (!parts || !measuring) return { graph, line: null }
  try {
    const outputs = await measure(measuring, opts.clientId, opts.signal)
    if (!outputs || opts.signal?.aborted) return { graph, line: MOTION_FIT_FAILED }
    const fit = planMotionFit(poseOf(outputs, FIGURE)[0], poseOf(outputs, parts.poseId), parts.width, parts.height)
    if (fit.status !== 'fit') return { graph, line: motionFitLine(fit) }
    const fitted = await drawFittedPicture(await picture(), fit.place, parts.width, parts.height)
    const name = await uploadMediaFile(fitted, 'lu-motion-character.png')
    return { graph: withMotionFit(graph, name, fit.wholeSkeleton), line: motionFitLine(fit) }
  } catch (err) {
    console.warn('[motion-fit]', err)
    return { graph, line: MOTION_FIT_FAILED }
  }
}
