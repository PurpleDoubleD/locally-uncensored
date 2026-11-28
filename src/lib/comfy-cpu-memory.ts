/**
 * A ComfyUI that renders on the processor, and the memory it needs there (A85).
 *
 * GitHub #276 (28.11.2026, Windows 11, 13th Gen Intel, 32 GB): every local
 * picture ended in
 *
 *   Generation failed: [enforce fail at alloc_cpu.cpp:117] data.
 *   DefaultCPUAllocator: not enough memory: you tried to allocate 3276800
 *   bytes. (CheckpointLoaderSimple)
 *
 * which is torch's CPU allocator giving up while the checkpoint loaded into
 * system memory. Nothing in Create had said beforehand that ComfyUI ran on the
 * processor at all, or that the model was larger than the machine could hold
 * there. Three things live here, all pure so they are tests and not
 * screenshots:
 *
 *  1. Is ComfyUI on the processor? Its own `/system_stats` answers that for
 *     every ComfyUI, also one LU did not start (an orphan of an earlier session
 *     or the user's own), where `startedCpu` from `get_comfy_gpu_status` is
 *     None and the Create banner used to stay silent.
 *  2. What a run needs there. Measured with ComfyUI 0.44.2 `--cpu` on
 *     28.11.2026 (Realistic Vision 6, a 2.13 GB fp16 checkpoint, 512 px):
 *     "model weight dtype torch.float32", peak RSS 10.4 GB of which 2.1 GB is
 *     the mapped file, so 8.3 GB of real memory. ComfyUI holds 16-bit weights
 *     as fp32 on the processor (comfy/model_management.py: should_use_fp16 and
 *     should_use_bf16 answer False for a CPU device), which doubles them; the
 *     text encoder stays fp16; the rest is torch and the working set. The rule
 *     below gives 2 x 2.13 + 4 = 8.3 GB for that run.
 *  3. What the user reads when it fails anyway: never the allocator line.
 */

const GIB = 1024 ** 3

/** Memory ComfyUI needs beyond the weights on the processor: torch, the
 *  latent and the decode. Measured, see the head of this file. */
export const CPU_RUN_OVERHEAD_BYTES = 4 * GIB

// ── 1. The device ────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** Is this `/system_stats` device ComfyUI's CPU pseudo-device? */
export function isCpuStatsDevice(dev: unknown): boolean {
  const d = isRecord(dev) ? dev : {}
  const type = String(d.type ?? '').trim().toLowerCase()
  const name = String(d.name ?? '').trim().toLowerCase()
  return type === 'cpu' || name === 'cpu' || name.startsWith('cpu:') || name.startsWith('cpu ')
}

/** True when ComfyUI reports the processor as its only device, false when it
 *  reports a card, null when the payload says neither. */
export function statsSayCpu(stats: unknown): boolean | null {
  const devices = isRecord(stats) && Array.isArray(stats.devices) ? stats.devices : null
  if (!devices || devices.length === 0) return null
  return devices.every(isCpuStatsDevice)
}

export interface Ram { totalBytes: number; freeBytes: number }

/** System memory as ComfyUI sees it (`system.ram_total` / `ram_free`). */
export function statsRam(stats: unknown): Ram | null {
  const sys = isRecord(stats) && isRecord(stats.system) ? stats.system : null
  const total = sys?.ram_total
  const free = sys?.ram_free
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return null
  if (typeof free !== 'number' || !Number.isFinite(free) || free < 0) return null
  return { totalBytes: total, freeBytes: Math.min(free, total) }
}

// ── 2. What a run needs ──────────────────────────────────────────────────

/** How many times its file size a weight file takes in memory on the
 *  processor. 16-bit files are upcast to fp32. An fp8 file stays fp8 when the
 *  fp32 copy does not fit (unet_dtype keeps fp8 once model_params * 2 exceeds
 *  the free memory), so its lower bound is the file itself; a GGUF file is
 *  dequantised per layer and stays as it is. */
export function cpuWeightFactor(filename: string): number {
  const f = filename.toLowerCase()
  if (f.endsWith('.gguf')) return 1
  if (/fp8|e4m3|e5m2|int8|nf4|fp4|q8_0|q4_/.test(f)) return 1
  if (/fp32|float32/.test(f)) return 1
  return 2
}

/** One file of a run: the model itself, or a companion (text encoder, VAE). */
export interface RunFile { filename: string; bytes: number; role: 'model' | 'text_encoder' | 'vae' | 'other' }

/** Bytes a run takes on the processor. The text encoder stays fp16 there
 *  (text_encoder_dtype), the VAE runs in fp32 (vae_dtype). */
export function cpuRunNeedBytes(files: readonly RunFile[]): number {
  let need = CPU_RUN_OVERHEAD_BYTES
  for (const f of files) {
    if (!(f.bytes > 0)) continue
    need += f.role === 'text_encoder' ? f.bytes : f.bytes * cpuWeightFactor(f.filename)
  }
  return need
}

export type CpuFit = 'fits' | 'tight' | 'too-big'

/** `tight`: more than is free now, but not more than the machine has, so
 *  unloading the chat model and closing programs can make it fit. */
export function cpuFit(needBytes: number, ram: Ram): CpuFit {
  if (needBytes <= ram.freeBytes) return 'fits'
  if (needBytes <= ram.totalBytes) return 'tight'
  return 'too-big'
}

export function gb(bytes: number): string {
  const v = bytes / GIB
  return v >= 10 ? `${Math.round(v)} GB` : `${v.toFixed(1)} GB`
}

/** The largest 16-bit model file that fits `roomBytes` on the processor. */
export function largestFittingFileBytes(roomBytes: number): number {
  return Math.max(0, (roomBytes - CPU_RUN_OVERHEAD_BYTES) / 2)
}

/** What fits instead: the largest installed model that fits, by name and
 *  size, or else the file size a model may have. Null when nothing does. */
export function smallerModelHint(
  roomBytes: number,
  installed: ReadonlyArray<{ name: string; bytes: number }>,
  current: string,
): string | null {
  const fitting = installed
    .filter((m) => m.name !== current && m.bytes > 0 && cpuRunNeedBytes([{ filename: m.name, bytes: m.bytes, role: 'model' }]) <= roomBytes)
    .sort((a, b) => b.bytes - a.bytes)
  if (fitting[0]) return `${displayName(fitting[0].name)} (${gb(fitting[0].bytes)})`
  const max = largestFittingFileBytes(roomBytes)
  return max >= 1 * GIB ? `a model file of ${gb(max)} or less` : null
}

function displayName(file: string): string {
  return file.replace(/\.(safetensors|ckpt|gguf|pt|pth|bin)$/i, '')
}

export interface CpuPlan {
  model: string
  needBytes: number
  ram: Ram
  fit: CpuFit
  /** A smaller model by name and size, or a file size, when this one does not fit. */
  smaller: string | null
  isWindows: boolean
}

/** The line Create shows before the run, or '' when the model fits. */
export function cpuFitLine(plan: CpuPlan | null | undefined): string {
  if (!plan || plan.fit === 'fits') return ''
  const need = `${displayName(plan.model)} needs about ${gb(plan.needBytes)} of memory on the processor`
  const smaller = plan.smaller ?? 'a smaller model'
  if (plan.fit === 'tight') {
    return `${need}, and ${gb(plan.ram.freeBytes)} of ${gb(plan.ram.totalBytes)} are free. LU unloads the chat model before the run. Close other programs too, or pick ${smaller}.`
  }
  const pageFile = plan.isWindows ? ' A larger Windows page file lets it start, but very slowly.' : ''
  return `${need}, more than the ${gb(plan.ram.totalBytes)} this computer has, so the run would fail. Pick ${smaller}, or render on a graphics card.${pageFile}`
}

// ── 3. When it fails anyway ──────────────────────────────────────────────

/** torch's CPU allocator ran out ("DefaultCPUAllocator: not enough memory"
 *  on Windows, "can't allocate memory" on Linux and macOS), or Python did. */
export function isCpuAllocatorError(message: string | null | undefined): boolean {
  const m = String(message ?? '').toLowerCase()
  return m.includes('defaultcpuallocator')
    || m.includes('alloc_cpu.cpp')
    || /not enough memory: you tried to allocate/.test(m)
    || /can't allocate memory: you tried to allocate/.test(m)
    || /^\s*memoryerror\b/.test(m)
}

/** The node a Create failure names at its end, as in `... bytes. (CheckpointLoaderSimple)`. */
export function nodeTypeInMessage(message: string): string | null {
  const first = message.split('\n')[0] ?? ''
  return /\(([A-Za-z0-9_]+)\)\s*$/.exec(first)?.[1] ?? null
}

/** The node a ComfyUI failure came from, carried on the error itself: the
 *  history path puts no "(Node)" into the message (found by the A85 e2e). */
export function withComfyNode(err: Error, node: unknown): Error {
  return typeof node === 'string' && node ? Object.assign(err, { comfyNode: node }) : err
}

export function comfyNodeOf(err: unknown): string | null {
  const node = (err as { comfyNode?: unknown } | null)?.comfyNode
  return typeof node === 'string' && node ? node : null
}

const LOADERS = /loader|checkpoint|unet|clip|vae|textencoder|text_encoder/i

/** The whole message for an allocator failure. The raw line never goes out. */
export function cpuMemoryFailureText(opts: {
  nodeType?: string | null
  onCpu: boolean
  plan?: CpuPlan | null
  isWindows: boolean
}): string {
  const loading = LOADERS.test(opts.nodeType ?? '')
  const where = opts.onCpu
    ? 'ComfyUI runs this model on the processor, and the computer ran out of memory'
    : 'The computer ran out of system memory'
  const when = loading ? ' while it loaded the model.' : ' during the run.'
  const plan = opts.plan
  const need = plan ? ` This model needs about ${gb(plan.needBytes)} there, the computer has ${gb(plan.ram.totalBytes)}.` : ''
  const smaller = plan?.smaller ? `Pick ${plan.smaller}` : loading ? 'Pick a smaller model' : 'Pick a smaller size or a smaller model'
  const card = opts.onCpu ? ', or render on a graphics card' : ''
  const pageFile = opts.isWindows ? ' Letting Windows manage the page file also helps.' : ''
  return `${where}${when}${need} ${smaller}${card}.${pageFile}`
}
