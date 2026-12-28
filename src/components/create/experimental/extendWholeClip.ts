// Extend Video on ComfyUI with a family that can continue a clip (GH #375):
// the new part is joined to the clip that is there, and ComfyUI brings it to
// that clip's size (api/video-continue addStitch). So the size settings only
// say what the new part is rendered at, and its length comes from "Add"
// (lib/long-video-run planExtension), not from the Frames slider.
//
// Not on the Mac, not on the cloud, and not for the other families: those
// make a separate clip from the last picture, at the size and frames set.

import { classifyModel, videoLaneModels } from '../../../api/comfyui'
import { isMlxImageHost } from '../../../api/mlx-image'
import { useCreateStore } from '../../../stores/createStore'
import { canMakeLongVideo } from '../../../lib/long-video'

/** What the settings say about the finished size, or null when size and
 *  Frames mean what they say. The model is the one the run takes. */
export function useExtendSizeLine(): string | null {
  return useCreateStore((s) => {
    if (s.intent() !== 'extend' || s.backend !== 'local' || isMlxImageHost()) return null
    // A picture without its clip is an ordinary single run (longVideoRequest).
    if (s.source && !s.extendClip) return null
    const lane = videoLaneModels(s.videoModelList, 'extend')
    const model = lane.find((m) => m.name === s.videoModel) ?? lane[0]
    if (!canMakeLongVideo(model?.type ?? classifyModel(s.videoModel))) return null
    // The source is the clip's last frame, so it has the clip's size.
    return s.source
      ? `The result keeps your clip's size, ${s.source.width}×${s.source.height} px.`
      : 'The result keeps the size of your clip.'
  })
}
