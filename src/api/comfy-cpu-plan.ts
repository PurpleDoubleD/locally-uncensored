/**
 * The measured half of lib/comfy-cpu-memory (A85): asks the running ComfyUI
 * which device it renders on and how much memory the machine has, reads the
 * model's size from the disk, and turns that into a plan for one run.
 *
 * Asked only while nothing renders. ComfyUI answers `/system_stats` from its
 * one event loop, and on a card that call waits on the allocator during a run
 * (A29); on the processor it is cheap, but the plan does not need to know.
 */
import { backendCall, comfyuiUrl, isWindows, localFetch } from './backend'
import { readModelDiskSizes, type ClassifiedModel } from './comfyui'
import { getImageBundles, getVideoBundles } from './model-bundles'
import {
  cpuFit, cpuRunNeedBytes, smallerModelHint, statsRam, statsSayCpu,
  type CpuPlan, type Ram, type RunFile,
} from '../lib/comfy-cpu-memory'

const STATS_LIMIT_MS = 4_000
const GIB = 1024 ** 3

export interface ComfyCpuFacts {
  /** ComfyUI renders on the processor: LU started it with --cpu, or ComfyUI
   *  itself reports the processor as its only device. */
  onCpu: boolean
  /** The processor answer came from ComfyUI, not from LU's own start. */
  reportedByComfy: boolean
  ram: Ram | null
}

/** One `/system_stats`, or null when ComfyUI does not answer in time. */
export async function readComfyStats(): Promise<unknown> {
  try {
    const res = await localFetch(comfyuiUrl('/system_stats'), { timeoutMs: STATS_LIMIT_MS })
    return res.ok ? await res.json() : null
  } catch {
    return null
  }
}

/** Pure: LU's own start record and ComfyUI's answer, together. */
export function combineCpuFacts(startedCpu: boolean, stats: unknown): ComfyCpuFacts {
  const reported = statsSayCpu(stats) === true
  return { onCpu: startedCpu || reported, reportedByComfy: reported && !startedCpu, ram: statsRam(stats) }
}

export async function comfyCpuFacts(): Promise<ComfyCpuFacts> {
  const [status, stats] = await Promise.all([
    backendCall<{ startedCpu?: boolean | null }>('get_comfy_gpu_status').catch(() => null),
    readComfyStats(),
  ])
  return combineCpuFacts(status?.startedCpu === true, stats)
}

function roleOf(subfolder: string | undefined): RunFile['role'] | null {
  const s = (subfolder ?? '').toLowerCase()
  if (s === 'text_encoders' || s === 'clip') return 'text_encoder'
  if (s === 'vae') return 'vae'
  // LoRAs and a second expert of the same model are left out: the plan is a
  // lower bound, and a Wan 2.2 high and low noise pair loads one at a time.
  return null
}

/** The companion files a catalogue bundle names for this model file. */
export function bundleCompanions(model: string): RunFile[] {
  for (const b of [...getImageBundles(), ...getVideoBundles()]) {
    if (!b.files.some((f) => f.filename === model)) continue
    const out: RunFile[] = []
    for (const f of b.files) {
      if (!f.filename || f.filename === model || !f.sizeGB) continue
      const role = roleOf(f.subfolder)
      if (role) out.push({ filename: f.filename, bytes: f.sizeGB * GIB, role })
    }
    return out
  }
  return []
}

/** Pure: the plan from what was measured. */
export function planFrom(opts: {
  model: ClassifiedModel
  modelBytes: number
  companions: RunFile[]
  ram: Ram
  installed: ReadonlyArray<{ name: string; bytes: number }>
  isWindows: boolean
}): CpuPlan {
  // A checkpoint whose header carries the text encoder needs no other file.
  const companions = opts.model.parts?.textEncoder ? opts.companions.filter((c) => c.role !== 'text_encoder') : opts.companions
  const needBytes = cpuRunNeedBytes([{ filename: opts.model.name, bytes: opts.modelBytes, role: 'model' }, ...companions])
  const fit = cpuFit(needBytes, opts.ram)
  // Tight: what is free now. Too big: three quarters of the machine, the
  // rest is the system and the programs a person keeps open.
  const room = fit === 'tight' ? opts.ram.freeBytes : opts.ram.totalBytes * 0.75
  return {
    model: opts.model.name,
    needBytes,
    ram: opts.ram,
    fit,
    smaller: fit === 'fits' ? null : smallerModelHint(room, opts.installed, opts.model.name),
    isWindows: opts.isWindows,
  }
}

/**
 * The plan for a run with `model`, or null when ComfyUI is on a card, does
 * not answer, or the size cannot be read. `candidates` are the models of the
 * same lane, for the smaller one to suggest.
 */
export async function planCpuRun(
  model: ClassifiedModel | null | undefined,
  candidates: readonly ClassifiedModel[],
  facts?: ComfyCpuFacts,
): Promise<CpuPlan | null> {
  if (!model) return null
  const f = facts ?? await comfyCpuFacts()
  if (!f.onCpu || !f.ram) return null
  const pool = candidates.some((c) => c.name === model.name) ? [...candidates] : [model, ...candidates]
  const sizes = await readModelDiskSizes(pool)
  const modelBytes = sizes.get(model.name) ?? 0
  if (!(modelBytes > 0)) return null
  return planFrom({
    model,
    modelBytes,
    companions: bundleCompanions(model.name),
    ram: f.ram,
    installed: [...sizes].map(([name, bytes]) => ({ name, bytes })),
    isWindows: isWindows(),
  })
}
