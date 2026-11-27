// Long videos from scenes (W46, 3.1.4): several scenes, each with its own
// words, made one after the other and handed back as one clip.
//
// Every scene after the first starts on the last frames of the one before,
// so there is no cut and no jump: on ComfyUI the way a long clip's sections
// already join (lib/long-video, api/video-continue: the overlap frames are
// held fixed and dropped once), on the Mac with the last frame as the start
// image of the next scene and the clips joined after (Rust video_join_clips,
// which drops each later clip's first frame: it is the last one before).
//
// A scene is one run at its own length (by default the Frames slider, on the
// Mac the Length slider), never past what the model learned: a scene longer
// than that would itself turn restless, which is what the sections exist for.
//
// A67 (Wan 2.2 "goes back to the start image, strangers turn up"): the
// sections of a long clip pad the image conditioning of every later section
// with the very first picture of the clip (ref_pad_image, dynamic-workflow).
// That anchors identity, but it also pulls each later section back towards
// that picture. Scenes are meant to move on, so their sections run without
// it (`refPad: false`).

import type { ModelType } from '../api/comfyui'
import { sectionSpec, type LongVideoPlan } from './long-video'

/** The most scenes one clip takes. Six scenes of five seconds is 30 s,
 *  the length the sections were proven to (LONG_SECONDS_CAP). */
export const MAX_SCENES = 6
export const MAX_SCENE_CHARS = 400

const snapUp = (frames: number, grid: number) => Math.ceil((Math.max(1, frames) - 1) / grid) * grid + 1
const snapDown = (frames: number, grid: number) => Math.floor((Math.max(1, frames) - 1) / grid) * grid + 1

/** The prompts of all scenes in order: the prompt window is scene 1, an
 *  empty later scene repeats the one before it. */
export function scenePrompts(prompt: string, further: readonly string[]): string[] {
  const out = [prompt.trim()]
  for (const t of further) out.push(t.trim() || out[out.length - 1])
  return out
}

/** The frames of each scene: its own length in seconds, or (0) the frames
 *  of the slider. */
export function sceneFrameList(count: number, seconds: readonly number[], fallbackFrames: number, fps: number): number[] {
  return Array.from({ length: count }, (_, i) => {
    const s = seconds[i] ?? 0
    return s > 0 && fps > 0 ? Math.round(s * fps) + 1 : fallbackFrames
  })
}

/** The frames one scene can run on ComfyUI: at least one grid step, at most
 *  what still fits the native length with the overlap of a later scene. */
export function sceneFrameBounds(type: ModelType | string): { min: number; max: number } | null {
  const spec = sectionSpec(type)
  return spec ? { min: spec.grid + 1, max: snapDown(spec.native - spec.overlap, spec.grid) } : null
}

/** Seconds of a frame count on the scene length slider (frame 0 is the start). */
export const sceneSecondsOf = (frames: number, fps: number) => (fps > 0 ? Math.round(((frames - 1) / fps) * 2) / 2 : 0)

/**
 * The sections of a clip of scenes on ComfyUI, one section per scene, from
 * the frames each scene asks for (`sceneFrameList`). Each is put on the
 * family's grid and held so that it fits the native length with the overlap
 * (which is on the grid for every family). Every later scene repeats the
 * overlap, so it is rendered that much longer.
 */
export function planScenes(type: ModelType | string, frames: readonly number[], fps?: number): LongVideoPlan | null {
  const spec = sectionSpec(type)
  if (!spec || frames.length < 2) return null
  const rate = fps && fps > 0 ? fps : spec.fps
  const fit = (f: number) => Math.min(snapDown(spec.native - spec.overlap, spec.grid), Math.max(spec.grid + 1, snapUp(f, spec.grid)))
  const sections = frames.map((f, i) => (i === 0 ? fit(f) : snapUp(fit(f) + spec.overlap, spec.grid)))
  const total = sections.reduce((sum, f, i) => sum + (i === 0 ? f : f - spec.overlap), 0)
  return { sections, overlap: spec.overlap, totalFrames: total, seconds: total / rate, fps: rate }
}

/** Frames of the joined Mac clip: every later clip loses its first frame,
 *  which is the last frame of the clip before. */
export function macSceneFrames(frames: readonly number[]): number {
  return frames.reduce((sum, f, i) => sum + (i === 0 ? f : f - 1), 0)
}

/** Where a scene run stands, as the progress view shows it. */
export interface SceneRunState {
  /** The scene running now, from 0. */
  index: number
  total: number
  /** When the run started and when the current scene started (ms). */
  startedAt: number
  sceneStartedAt: number
  /** How long each finished scene took (ms). */
  durations: number[]
  /** Seconds of the finished clip, for the line under the bars. */
  seconds: number
}

/** The fill of every scene's bar, 0 to 100: done ones full, the current one
 *  at the step's progress, the rest empty. */
export function sceneBars(run: SceneRunState, stepPercent: number): number[] {
  const p = Math.max(0, Math.min(100, stepPercent || 0))
  return Array.from({ length: run.total }, (_, i) => (i < run.index ? 100 : i === run.index ? p : 0))
}

/** The whole clip's progress, 0 to 100. */
export function sceneOverall(run: SceneRunState, stepPercent: number): number {
  if (run.total < 1) return 0
  const p = Math.max(0, Math.min(100, stepPercent || 0)) / 100
  return Math.min(100, ((Math.min(run.index, run.total) + p) / run.total) * 100)
}

/**
 * The time left in seconds, or null while there is nothing to go on. After a
 * finished scene every scene is taken to last what the finished ones did on
 * average (the first one loads the model and runs longest, so the estimate
 * errs high and comes down). Before that, the current scene's own progress
 * stands for all of them, once it is past 5 %. Its percent counts only while
 * the sampler runs (`sampling`): the percent of a loading step stands still
 * for minutes and would make the time grow.
 */
export function sceneRemaining(run: SceneRunState, stepPercent: number, now: number, sampling = true): number | null {
  const inScene = Math.max(0, now - run.sceneStartedAt)
  const left = run.total - run.index - 1
  const p = sampling ? Math.max(0, Math.min(100, stepPercent || 0)) / 100 : 0
  let perScene: number
  if (run.durations.length > 0) {
    perScene = run.durations.reduce((a, b) => a + b, 0) / run.durations.length
  } else {
    if (p < 0.05) return null
    perScene = inScene / p
  }
  const thisLeft = p > 0.05 ? (inScene / p) * (1 - p) : Math.max(0, perScene - inScene)
  return Math.max(0, Math.round((thisLeft + left * perScene) / 1000))
}

/** A scene run at its start. */
export function startSceneRun(total: number, seconds: number, now: number): SceneRunState {
  return { index: 0, total, startedAt: now, sceneStartedAt: now, durations: [], seconds }
}

/** The run once scene `index` starts: the scenes before it are done. */
export function advanceSceneRun(run: SceneRunState, index: number, now: number): SceneRunState {
  if (index <= run.index) return run
  return { ...run, index, sceneStartedAt: now, durations: [...run.durations, now - run.sceneStartedAt] }
}

/** The Mac starts every later scene from a frame: a model that only makes
 *  clips from words cannot. */
export const MAC_SCENES_NEED_START_IMAGE =
  'Each scene starts from the last frame of the one before, so it needs a model that takes a start image. Pick one in the model picker, or make it one scene.'
