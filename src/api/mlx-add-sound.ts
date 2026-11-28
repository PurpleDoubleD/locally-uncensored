/**
 * Add Sound on a Mac (3.1.4, W67): start `video_add_sound` and wait for it on
 * the progress of the video lane, which it shares (commands/video.rs). The
 * result is the original clip with its new sound, an mp4 on disk.
 */
import { invokeMedia } from './mlx-invoke'
import { cancelVideo, getVideoProgress, readVideoAsBlobUrl } from './mlx-video'
import { videoRunGivenUp, videoRunProgress, videoRunStatus } from '../lib/mlx-video-progress'
import { waitOrAbort } from '../lib/bundle-install'

export interface AddSoundStarted {
  ok: boolean
  jobId: string
  output: string
  seed: number
}

export interface AddSoundResult {
  url: string | undefined
  output: string
  seed: number
  elapsedSec: number
}

/** A run that was stopped by the user. Not an error to show. */
export class AddSoundCancelled extends Error {
  constructor() {
    super('Cancelled')
    this.name = 'AddSoundCancelled'
  }
}

const POLL_MS = 1500

export async function runAddSound(
  request: { id: string; video: string; prompt: string; seed?: number },
  watch: { signal?: AbortSignal; onProgress?: (percent: number, text: string) => void; now?: () => number },
): Promise<AddSoundResult> {
  const now = watch.now ?? Date.now
  const started = now()
  const job = await invokeMedia<AddSoundStarted>('video_add_sound', request)
  let lastStep: number | null = null
  let lastStepAt = now()
  const stop = async (): Promise<never> => {
    try { await cancelVideo() } catch { /* already over */ }
    throw new AddSoundCancelled()
  }
  if (watch.signal?.aborted) return stop()
  for (;;) {
    try {
      await waitOrAbort(POLL_MS, watch.signal)
    } catch {
      return stop()
    }
    const given = videoRunGivenUp({ elapsedMs: now() - started, step: lastStep, sinceStepChangeMs: now() - lastStepAt })
    if (given) {
      try { await cancelVideo() } catch { /* already over */ }
      throw new Error(given)
    }
    const p = await getVideoProgress()
    const elapsedSec = Math.round((now() - started) / 1000)
    const at = videoRunStatus(p.logs, elapsedSec)
    watch.onProgress?.(at.percent, at.text.replace('Generating the video', 'Making the sound').replace('writing the clip', 'laying the sound under the clip'))
    const step = videoRunProgress(p.logs)?.step ?? null
    if (step !== lastStep) { lastStep = step; lastStepAt = now() }
    if (p.status === 'complete') {
      let url: string | undefined
      try {
        url = await readVideoAsBlobUrl(job.output)
      } catch (e) {
        console.error('read_media_file failed for an Add Sound clip', e)
      }
      return { url, output: job.output, seed: job.seed, elapsedSec }
    }
    if (p.status === 'error') throw new Error(p.error || 'Add Sound stopped without a clip.')
  }
}
