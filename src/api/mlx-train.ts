/**
 * Character training on the Mac (src-tauri commands/mlx_train.rs).
 *
 * Windows and Linux train a character with musubi-tuner on CUDA
 * (api/trainer.ts). A Mac has no CUDA, so it trains with the trainer of its
 * own image engine, mflux, on the Z-Image Turbo pack Create already runs.
 * The result is the same kind of file, `char_<trigger>_zimage.safetensors`,
 * and lands in the Mac's LoRA folder, where the Use shelf finds it.
 *
 * The functions of api/trainer.ts call these on a Mac, so the run in
 * useCreate is the same on every system.
 */
import { invokeMedia } from './mlx-invoke'
import type { TrainBaseId } from '../lib/train-bases'

export interface MacTrainStatus {
  engineReady: boolean
  /** The pack a run trains on, or null when no Z-Image Turbo pack is there. */
  base: string | null
  /** Whether the training adapter is on disk. The first run fetches it. */
  adapterReady: boolean
  adapterBytes: number
  minRamGB: number
  /** Why this Mac cannot train at all, or null. */
  memoryRefusal: string | null
  running: boolean
  /** 3.1.4: the base asked about, why this Mac does not train it, and
   *  whether FLUX.2 Klein's base (fetched by its first run) is on disk. */
  trainBase?: TrainBaseId
  trainBaseRefusal?: string | null
  /** 3.1.4: the base the picked model fetches on its first run (FLUX.2
   *  Klein, Krea 2), null for Z-Image, which trains on the Turbo pack. */
  fetchedBase?: { label: string; ready: boolean; bytes: number } | null
}

export interface MacTrainProgress {
  job: string | null
  status: 'idle' | 'running' | 'complete' | 'error' | 'cancelled'
  phase: string
  percent: number
  step: number
  steps: number
  trigger: string | null
  error: string | null
  output: string | null
  /** The bytes of the base download so far and in all, 0 outside it. */
  bytesDone?: number
  bytesTotal?: number
  baseLabel?: string | null
  logs: string[]
  running: boolean
}

/** The run the Mac trains under, so a Cancel reaches this run and no other. */
const RUN = 'character-training'

export async function getMacTrainStatus(trainBase?: TrainBaseId): Promise<MacTrainStatus> {
  return invokeMedia<MacTrainStatus>('mlx_train_status', trainBase ? { trainBase } : undefined)
}

export async function clearMacTrainSet(set: string): Promise<void> {
  await invokeMedia('mlx_train_clear', { set })
}

export async function stageMacTrainPhoto(set: string, bytes: number[] | Uint8Array, caption: string): Promise<{ staged: string }> {
  return invokeMedia<{ staged: string }>('mlx_train_stage', { set, data: bytesToBase64(bytes), caption })
}

/** `trigger` is the name the file is made of (`char_<trigger>_zimage`, or
 *  `style_<trigger>_zimage` for kind 'style'); the captions carry the trigger
 *  word itself. */
export async function startMacTraining(set: string, trigger: string, steps?: number, kind?: 'character' | 'style', trainBase?: TrainBaseId): Promise<{ status: string }> {
  await invokeMedia('mlx_train_start', { set, trigger, steps: steps ?? null, run: RUN, kind: kind ?? null, trainBase: trainBase ?? null })
  return { status: 'started' }
}

export async function getMacTrainProgress(): Promise<MacTrainProgress> {
  return invokeMedia<MacTrainProgress>('mlx_train_progress')
}

export async function cancelMacTraining(): Promise<void> {
  await invokeMedia('mlx_train_cancel', { run: RUN })
}

/** The progress of a Mac run in the shape the Windows trainer reports it
 *  (`TrainingRunStatus` of api/trainer.ts). A failed run carries its reason
 *  as the phase, which is where useCreate reads the message of a failure. */
export function macTrainRunStatus(p: MacTrainProgress): { status: string; phase: string; logs: string[]; step: number; totalSteps: number; bytesDone?: number; bytesTotal?: number } {
  return {
    status: p.status,
    phase: p.status === 'error' ? (p.error ?? p.phase) : p.phase,
    logs: Array.isArray(p.logs) ? p.logs : [],
    step: p.step,
    totalSteps: p.steps,
    ...(p.bytesTotal ? { bytesDone: p.bytesDone ?? 0, bytesTotal: p.bytesTotal } : {}),
  }
}

/** The line under the train inputs: how long and what the first run fetches. */
/** What a Mac lacks before it can train, or null. The standard Mac setup
 *  brings the image engine with SD-Turbo; the engine a run trains with
 *  arrives with Z-Image Turbo, so one install answers both (GH #194). */
export function macTrainMissing(s: Pick<MacTrainStatus, 'engineReady' | 'base'>, trainBase: TrainBaseId = 'zimage'): string | null {
  // 3.1.4: FLUX.2 Klein and Krea 2 train on their own base, which their
  // first run fetches; they need the engine, not the Z-Image pack.
  if (trainBase !== 'zimage' && s.engineReady) return null
  if (s.engineReady && s.base) return null
  // Said for a character and a style alike (3.0.9 P8): both train on it.
  return 'Training on this Mac needs Z-Image Turbo, about 6 GB. The standard setup does not install it.'
}

export function macTrainNote(
  stepsNote: string,
  s: Pick<MacTrainStatus, 'adapterReady' | 'adapterBytes' | 'fetchedBase'>,
  kind: 'character' | 'style' = 'character',
  trainBase: TrainBaseId = 'zimage',
): string {
  const fetched = trainBase === 'zimage' ? null : s.fetchedBase
  const first = fetched
    ? (fetched.ready || !fetched.bytes ? '' : ` The first run also downloads the ${fetched.label} base model, about ${Math.round(fetched.bytes / 1_073_741_824)} GB.`)
    : (s.adapterReady ? '' : ` The first run also downloads a ${Math.round(s.adapterBytes / 1_000_000)} MB training adapter.`)
  return `Runs on this Mac and takes a while (${stepsNote}). The local chat model pauses for the run.${first} The ${kind === 'style' ? 'style' : 'character'} lands in your LoRA folder.`
}

function bytesToBase64(bytes: number[] | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
  let binary = ''
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}
