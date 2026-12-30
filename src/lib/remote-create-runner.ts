/**
 * Create over the desktop: the part of a phone's Create job that runs in this
 * window. No interface here; the bar that shows it is
 * components/layout/RemoteCreateBar.tsx.
 *
 * Rust keeps the job table (src-tauri/src/commands/remote_create.rs) and hands
 * a job over through the event `remote-create-job`. This file makes the media
 * with the same functions the chat tools use (`generateMediaForRemote` in
 * api/mcp/builtin-tools.ts, which calls executeImageGenerate and
 * executeVideoGenerate) for an image or a clip, a character and an edit on
 * ComfyUI; the other kinds of stage 2 (CREATE-V2.md) run in
 * lib/remote-create-lanes.ts with the functions of the Create tab. It reports
 * back through `remote_create_progress` and `remote_create_finish`, and
 * answers the questions for capabilities and the gallery. It reports what an engine says: ComfyUI's progress
 * events and the hand-off phases. It starts no timer of its own; a WebView in
 * the background is throttled, so Rust reads the Mac engines itself and fails
 * a job that goes quiet.
 *
 * What goes back is a path or a ComfyUI file name. Rust decides whether that
 * file is inside an output folder; nothing here is trusted for that.
 */
import { create } from 'zustand'
import { backendCall, isTauri } from '../api/backend'
import { fileUrlToPath } from './local-media-url'
import { isMediaFailureResult } from './media-result'
import { log } from './logger'
import { blockMessageFor, checkPromptSafety } from './render/safety'
import { resolveRunSeed } from './run-seed'
import { framesOnRange } from './video-length'
import { FROM_YOUR_PHONE, type GalleryOut, type LaneCaps, type LaneInput, type LaneKind, type LaneWatch } from './remote-create-lanes'

export const REMOTE_CREATE_EVENT = 'remote-create-job'

export type RemoteCreateKind = LaneKind

/** 3D (3.1.0) is made in LU Cloud only in v1, never on the user's computer. */
export const THREE_D_NOT_ON_COMPUTER = '3D models are made in LU Cloud, not on your computer.'
export type RemoteCreateTool = 'mlx' | 'comfyui'

export interface RemoteCreateJob {
  id: string
  kind: RemoteCreateKind
  prompt: string
  negative: string
  model: string | null
  width: number | null
  height: number | null
  steps: number | null
  seed: number | null
  count: number
  conversation_id: string
  /** Mac: the uploaded start image on disk. */
  input_path?: string
  /** ComfyUI: the uploaded image, copied into ComfyUI's input folder. */
  input_comfy_name?: string
  /** Stage 2: every input in order (source first) with its size, and the
   *  mask of an edit. */
  inputs?: LaneInput[]
  mask?: LaneInput | null
  character?: string | null
  factor?: number | null
  lyrics?: string | null
  duration?: number | null
  /** GH #287: a clip's length in frames, set on the phone. Unset: the usual length. */
  frames?: number | null
  /** A76: LoRAs picked on the phone, `[{name, strength}]`. */
  loras?: { name: string; strength: number }[]
}

export interface RemoteCreateRunning {
  id: string
  kind: RemoteCreateKind
  prompt: string
  progress: number
  step_text: string
  count: number
}

export type RemoteCreateEvent =
  | { action: 'run'; job: RemoteCreateJob }
  | { action: 'cancel'; id: string; kind?: RemoteCreateKind }
  | { action: 'capabilities'; request_id: string }
  | { action: 'gallery'; request_id: string }
  | { action: 'state'; running: RemoteCreateRunning | null; queued: number }

/** A result as Rust takes it: a path, or a name in ComfyUI's output folder. */
export interface RemoteCreateOutput {
  path?: string
  comfyFilename?: string
  comfySubfolder?: string
  /** A75: what it was made with, for the phone's gallery (Rust passes it on). */
  seed?: number
  steps?: number
  cfg?: number
  loras?: { name: string; strength: number }[]
}

/** What a picture was really made with, for its gallery entry. Null: not known here. */
export interface RemoteCreateUsed {
  seed: number | null
  steps: number | null
  cfg: number | null
  /** A76: the LoRAs the picture ran with. */
  loras?: { name: string; strength: number }[]
}

export interface RemoteCreateModel { id: string; name: string }
export type RemoteCreateModels = LaneCaps

export interface RemoteCreateDeps {
  tool: RemoteCreateTool
  generate: (media: 'image' | 'video', args: Record<string, unknown>, conversationId: string) => Promise<string>
  /** The kinds of stage 2 that do not run as an image_generate call:
   *  upscale, removebg, music everywhere, edit and image to image on a Mac. */
  runLane: (job: RemoteCreateJob, watch: LaneWatch) => Promise<string>
  cancel: (conversationId: string, media: 'image' | 'video' | 'audio') => void
  listModels: () => Promise<RemoteCreateModels>
  desktopBusy: () => boolean
  /** The input image as the generation reads it, from what Rust staged. */
  inputRef: (job: RemoteCreateJob) => string | undefined
  /** Edit on ComfyUI: the further references and the mask as image_generate
   *  reads them (names in ComfyUI's input folder). */
  editArgs?: (job: RemoteCreateJob) => Record<string, unknown>
  progress: (id: string, p: { progress?: number; stepText?: string; index?: number }) => Promise<boolean>
  finish: (id: string, ok: boolean, error: string | null, outputs: RemoteCreateOutput[]) => Promise<unknown>
  replyCapabilities: (requestId: string, caps: Record<string, unknown>) => Promise<unknown>
  /** The desktop gallery as Rust reads it. */
  galleryItems: () => GalleryOut[]
  replyGallery: (requestId: string, items: GalleryOut[]) => Promise<unknown>
  addToGallery: (job: RemoteCreateJob, output: RemoteCreateOutput, index: number, used?: RemoteCreateUsed) => void
  /** The size of a filed picture, once Rust has read its file. */
  setGallerySize?: (job: RemoteCreateJob, index: number, size: { width: number; height: number }) => void
  /** A76 (GH #272): the picks of a job that still run with `model`, checked against the folder. */
  checkLoras?: (model: string, picks: { name: string; strength: number }[]) => Promise<{ name: string; strength: number }[]>
  /** Steps and CFG the engine used for the last image of a conversation (ComfyUI). */
  usedSampling?: (conversationId: string) => { steps: number; cfg: number } | null
  /** Engine signals while a generation runs: a fraction of the current item
   *  and/or a short text. Returns the unsubscribe. */
  watchEngine?: (onSignal: (fraction: number | null, text: string | null) => void) => () => void
  now?: () => number
}

/** What the bar shows. Fed by Rust's `state` events only. */
interface RemoteCreateBarState {
  running: RemoteCreateRunning | null
  queued: number
}
export const useRemoteCreateStore = create<RemoteCreateBarState>()(() => ({ running: null, queued: 0 }))

const isVideoKind = (k: RemoteCreateKind) => k === 'video' || k === 'image-to-video'

/** What a kind makes, for the gallery and the cancel. */
export function mediaOf(kind: RemoteCreateKind): 'image' | 'video' | 'audio' {
  return isVideoKind(kind) ? 'video' : kind === 'music' ? 'audio' : 'image'
}

/** Does this kind run as a lane (lib/remote-create-lanes) on this engine? */
export function runsAsLane(kind: RemoteCreateKind, tool: RemoteCreateTool): boolean {
  if (kind === 'upscale' || kind === 'removebg' || kind === 'music') return true
  return tool === 'mlx' && (kind === 'edit' || kind === 'image-to-image')
}

/** Does a run of this kind take a seed? A cut-out does not, nor does the upscale model of ComfyUI. */
export function takesSeed(kind: RemoteCreateKind, tool: RemoteCreateTool): boolean {
  return kind !== 'removebg' && (kind !== 'upscale' || tool === 'mlx')
}

/**
 * The file a media tool result names, or null for a failure or a result with
 * no file on disk. The URL is the last line that is one (a prompt may hold a
 * line break of its own).
 */
export function parseMediaResult(text: string): RemoteCreateOutput | null {
  if (!text || isMediaFailureResult(text)) return null
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean).reverse()
  for (const line of lines) {
    const path = fileUrlToPath(line)
    if (path) return { path }
    if (/^https?:\/\//i.test(line)) {
      let url: URL
      try { url = new URL(line) } catch { continue }
      if (!url.pathname.endsWith('/view')) continue
      if ((url.searchParams.get('type') ?? 'output') !== 'output') continue
      const filename = url.searchParams.get('filename')
      if (!filename) continue
      return { comfyFilename: filename, comfySubfolder: url.searchParams.get('subfolder') ?? '' }
    }
  }
  return null
}

/** The first line of a failed result, for the phone. */
function reason(text: string): string {
  const first = (text || '').split('\n')[0].trim()
  return first.slice(0, 400) || 'The generation made no file.'
}

/** The picture sizes in Rust's answer to `finish`, one per output in order.
 *  Rust leaves out an output it refused, and then the rest cannot be told
 *  apart; a clip or a track has none. */
function sizesOf(answer: unknown, outputs: number): ({ width: number; height: number } | null)[] {
  const results = (answer as { results?: unknown } | null)?.results
  if (!Array.isArray(results) || results.length !== outputs) return []
  return results.map((r: { width?: unknown; height?: unknown } | null) => {
    const { width, height } = r ?? {}
    return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? { width, height } : null
  })
}

interface Current {
  id: string
  conversationId: string
  media: 'image' | 'video' | 'audio'
  cancelled: boolean
  abort: AbortController
}

export interface RemoteCreateRunner {
  handle: (event: RemoteCreateEvent) => Promise<void>
  currentJobId: () => string | null
}

export function createRemoteCreateRunner(deps: RemoteCreateDeps): RemoteCreateRunner {
  const now = deps.now ?? (() => Date.now())
  let current: Current | null = null
  let chain: Promise<void> = Promise.resolve()

  async function defaultModel(kind: RemoteCreateKind): Promise<string | null> {
    try {
      const caps = await deps.listModels()
      return caps.kinds[kind]?.models[0]?.id ?? null
    } catch {
      return null
    }
  }

  /** GH #287: the phone's length on the model's grid and inside its range,
   *  by this window's own list (the generation refuses more than the range
   *  allows). Undefined: none set, or the model takes none from the phone. */
  async function framesFor(job: RemoteCreateJob, model: string | null): Promise<number | undefined> {
    if (typeof job.frames !== 'number' || !Number.isFinite(job.frames) || !model) return undefined
    try {
      const range = (await deps.listModels()).kinds[job.kind]?.models.find((m) => m.id === model)?.frames
      return range ? framesOnRange(job.frames, range) : undefined
    } catch {
      return undefined
    }
  }

  async function run(job: RemoteCreateJob): Promise<void> {
    const media = mediaOf(job.kind)
    const own: Current = { id: job.id, conversationId: job.conversation_id, media, cancelled: false, abort: new AbortController() }
    current = own
    const lane = runsAsLane(job.kind, deps.tool)
    const count = lane ? 1 : Math.max(1, job.count | 0)
    let index = 0
    let lastSent = 0
    // Engine signals arrive per sampler step: passed on at most twice a second.
    const report = (fraction: number | null, text: string | null) => {
      if (own.cancelled) return
      const t = now()
      if (t - lastSent < 500 && fraction !== null) return
      lastSent = t
      const p = fraction === null ? undefined : (index + Math.min(1, Math.max(0, fraction))) / count
      void deps.progress(job.id, { progress: p, stepText: text ?? undefined, index }).then((alive) => {
        if (!alive) own.cancelled = true
      }).catch(() => null)
    }
    let stopWatch: (() => void) | undefined
    const outputs: RemoteCreateOutput[] = []
    // Which gallery entry each output is: a picture that failed leaves a gap.
    const filed: number[] = []
    let error: string | null = null
    try {
      // The same gate as Create and the chat (lib/render/safety.ts), before
      // anything runs: a lane (edit, music, upscale, cut-out) reaches the
      // engines without image_generate, so it would pass unchecked otherwise.
      // The negative prompt is read apart (B30).
      const verdict = checkPromptSafety(`${job.prompt} ${job.lyrics ?? ''} ${job.character ?? ''}`, { negative: job.negative })
      if (verdict.blocked) throw new Error(blockMessageFor(verdict.reason))
      // After the gate on purpose: a refused prompt reads as refused, whatever the kind.
      if ((job.kind as string) === '3d') throw new Error(THREE_D_NOT_ON_COMPUTER)
      if (!(await deps.progress(job.id, { progress: 0, stepText: 'Starting', index: 0 }))) return
      stopWatch = deps.watchEngine?.(report)
      if (lane) {
        if (!(await deps.progress(job.id, { progress: 0, stepText: 'Generating', index: 0 }))) {
          own.cancelled = true
        } else {
          // GH #272: a lane draws its seed here too, as the pictures below do.
          const seed = takesSeed(job.kind, deps.tool) ? resolveRunSeed(job.seed ?? -1) : null
          const text = await deps.runLane({ ...job, seed }, { report, signal: own.abort.signal })
          if (!own.cancelled) {
            const out = parseMediaResult(text)
            if (out) {
              outputs.push({ ...out, ...(seed !== null ? { seed } : {}) })
              filed.push(0)
              try { deps.addToGallery(job, out, 0, { seed, steps: job.steps, cfg: null }) } catch (e) { log.warn('remote_create.gallery_failed', { err: e }) }
            } else {
              error = reason(text)
            }
          }
        }
      } else {
        // A run without a model would open the model picker on the desktop
        // and wait for a click there. The phone left it out: the first
        // installed. A character brings its own model.
        const model = job.model || (job.character ? null : await defaultModel(job.kind))
        const inputImage = deps.inputRef(job)
        // A75 (GH #272): a random seed is drawn here, once, as Create does since
        // #110, so the gallery can say which one it was. The engine keeps a
        // number it is given.
        const baseSeed = resolveRunSeed(job.seed ?? -1)
        // A76: the LoRAs picked on the phone, checked again here. Rust lets
        // them through only for a picture without a character.
        const picks = (job.kind === 'image' || job.kind === 'image-to-image') && model && !job.character ? job.loras ?? [] : []
        const loras = picks.length && model ? await deps.checkLoras?.(model, picks).catch(() => []) ?? [] : []
        const frames = media === 'video' ? await framesFor(job, model) : undefined
        for (index = 0; index < count; index++) {
          if (own.cancelled) break
          const label = count > 1 ? `${media === 'video' ? 'Clip' : 'Image'} ${index + 1} of ${count}` : 'Generating'
          if (!(await deps.progress(job.id, { progress: index / count, stepText: label, index }))) {
            own.cancelled = true
            break
          }
          const args: Record<string, unknown> = { prompt: job.prompt }
          if (job.negative) args.negativePrompt = job.negative
          if (model) args.model = model
          if (job.width) args.width = job.width
          if (job.height) args.height = job.height
          if (job.steps) args.steps = job.steps
          if (frames !== undefined) args.frames = frames
          args.seed = baseSeed + index
          if (inputImage) args.inputImage = inputImage
          if (loras.length) {
            args.lora = loras.map((l) => l.name)
            args.loraStrength = loras.map((l) => l.strength)
          }
          if (job.character) args.character = job.character
          if (job.kind === 'edit') Object.assign(args, deps.editArgs?.(job) ?? {})
          const text = await deps.generate(media === 'video' ? 'video' : 'image', args, job.conversation_id)
          const sampled = media === 'image' ? deps.usedSampling?.(job.conversation_id) ?? null : null
          if (own.cancelled) break
          const out = parseMediaResult(text)
          if (out) {
            filed.push(index)
            const used: RemoteCreateUsed = { seed: baseSeed + index, steps: sampled?.steps ?? job.steps, cfg: sampled?.cfg ?? null, ...(loras.length ? { loras } : {}) }
            outputs.push({
              ...out, seed: baseSeed + index,
              ...(used.steps !== null ? { steps: used.steps } : {}), ...(used.cfg !== null ? { cfg: used.cfg } : {}), ...(loras.length ? { loras } : {}),
            })
            try { deps.addToGallery(job, out, index, used) } catch (e) { log.warn('remote_create.gallery_failed', { err: e }) }
          } else {
            error = reason(text)
          }
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    } finally {
      stopWatch?.()
      if (current === own) current = null
    }
    // Rust has the job as cancelled already, nothing to report.
    if (own.cancelled) return
    try {
      const answer = await deps.finish(job.id, outputs.length > 0, error, outputs)
      // The phone names a size only when one was set, and an edit or an
      // enlargement comes out at another: the size is the one of the file.
      sizesOf(answer, outputs.length).forEach((size, i) => { if (size) deps.setGallerySize?.(job, filed[i], size) })
    } catch (e) {
      log.warn('remote_create.finish_failed', { err: e })
    }
  }

  async function capabilities(requestId: string): Promise<void> {
    let caps: RemoteCreateModels
    try {
      caps = await deps.listModels()
    } catch {
      caps = { kinds: {}, engine_ready: false }
    }
    await deps.replyCapabilities(requestId, { ...caps, desktop_busy: deps.desktopBusy() })
  }

  async function gallery(requestId: string): Promise<void> {
    let items: GalleryOut[] = []
    try { items = deps.galleryItems() } catch (e) { log.warn('remote_create.gallery_list_failed', { err: e }) }
    await deps.replyGallery(requestId, items)
  }

  return {
    currentJobId: () => current?.id ?? null,
    handle: async (event) => {
      switch (event.action) {
        case 'run':
          // Rust hands over one job at a time; the chain keeps it so here too.
          chain = chain.then(() => run(event.job)).catch(() => {})
          return chain
        case 'cancel':
          if (current && current.id === event.id && !current.cancelled) {
            current.cancelled = true
            current.abort.abort()
            deps.cancel(current.conversationId, current.media)
          }
          return
        case 'capabilities':
          return capabilities(event.request_id).catch((e) => log.warn('remote_create.capabilities_failed', { err: e }))
        case 'gallery':
          return gallery(event.request_id).catch((e) => log.warn('remote_create.gallery_failed', { err: e }))
        case 'state':
          useRemoteCreateStore.setState({ running: event.running, queued: event.queued })
          return
      }
    },
  }
}

// ── The real desktop ─────────────────────────────────────────────────────

const HANDOFF_TEXT: Record<string, string> = {
  deciding: 'Preparing',
  freeing_vram: 'Freeing memory for the model',
  loading_image_model: 'Loading the model',
  generating: 'Generating',
  restoring_text: 'Finishing',
}

async function realDeps(): Promise<RemoteCreateDeps> {
  const { isMlxImageHost } = await import('../api/mlx-image')
  const tool: RemoteCreateTool = isMlxImageHost() ? 'mlx' : 'comfyui'
  return {
    tool,
    generate: async (media, args, conversationId) => {
      const { generateMediaForRemote } = await import('../api/mcp/builtin-tools')
      return generateMediaForRemote(media, args, conversationId)
    },
    cancel: (conversationId, media) => {
      if (tool === 'comfyui') {
        // Ends exactly this conversation's prompt, by its id.
        void import('../api/vram-handoff').then(({ requestGenerationCancel }) => requestGenerationCancel(conversationId))
        return
      }
      // Music on a Mac ends through the run's own signal (runMacMusic).
      if (media === 'video') void import('../api/mlx-video').then(({ cancelVideo }) => cancelVideo()).catch(() => null)
      else if (media === 'image') void import('../api/mlx-image').then(({ cancelMlxGenerate }) => cancelMlxGenerate()).catch(() => null)
    },
    runLane: async (job, watch) => {
      const lanes = await import('./remote-create-lanes')
      return tool === 'mlx' ? lanes.runLaneOnMac(job, watch) : lanes.runLaneOnComfy(job)
    },
    editArgs: (job) => {
      const names = (job.inputs ?? []).slice(1).map((i) => i.input_comfy_name).filter((n): n is string => !!n)
      const mask = job.mask?.input_comfy_name
      // The strength the Edit slider has, at most what Edit repaints.
      const denoise = Math.min(createStoreRef?.getState().denoise ?? 0.75, 0.95)
      return { denoise, ...(names.length ? { referenceImages: names } : {}), ...(mask ? { maskImage: mask } : {}) }
    },
    listModels: async () => {
      const lanes = await import('./remote-create-lanes')
      return tool === 'mlx' ? lanes.macCapabilities() : lanes.comfyCapabilities()
    },
    galleryItems: () => {
      const items = galleryStoreRef?.getState().gallery ?? []
      return galleryForRemoteRef ? galleryForRemoteRef(items) : []
    },
    replyGallery: (requestId, items) => backendCall('remote_create_gallery_reply', { requestId, items }),
    desktopBusy: () => {
      const s = createStoreRef?.getState()
      return !!s?.isGenerating
    },
    inputRef: (job) => {
      if (job.input_path) return job.input_path
      if (job.input_comfy_name && getImageUrlRef) return getImageUrlRef(job.input_comfy_name, '', 'input')
      return undefined
    },
    progress: (id, p) => backendCall<boolean>('remote_create_progress', { id, progress: p.progress, stepText: p.stepText, index: p.index }),
    finish: (id, ok, error, outputs) => backendCall('remote_create_finish', { id, ok, error, outputs }),
    replyCapabilities: (requestId, capabilities) => backendCall('remote_create_capabilities_reply', { requestId, capabilities }),
    usedSampling: (conversationId) => takeImageSamplingRef?.(conversationId) ?? null,
    checkLoras: async (model, picks) => (await import('./remote-create-lanes')).lorasForJob(tool, model, picks),
    addToGallery: (job, out, index, used) => {
      const add = createStoreRef?.getState().addToGallery
      if (!add) return
      const name = out.path ? out.path.split(/[\\/]/).pop() || `remote-${Date.now()}` : out.comfyFilename ?? `remote-${Date.now()}`
      add({
        id: `${job.id}-${index}`,
        type: mediaOf(job.kind),
        filename: name,
        subfolder: out.comfySubfolder ?? '',
        ...(out.comfyFilename ? { comfyType: 'output' } : {}),
        ...(out.path ? { localPath: out.path } : {}),
        prompt: job.prompt,
        negativePrompt: job.negative,
        model: job.model ?? '',
        modelType: 'unknown',
        seed: used?.seed ?? (job.seed !== null ? job.seed + index : 0),
        steps: used?.steps ?? job.steps ?? 0,
        cfgScale: used?.cfg ?? 0,
        ...(used?.loras?.length ? { loras: used.loras } : {}),
        sampler: '',
        scheduler: '',
        width: job.width ?? 0,
        height: job.height ?? 0,
        batchSize: 1,
        createdAt: Date.now(),
        // The two tools that take no seed and no model of the picker: their
        // line in the gallery leaves both out (lib/render/result-facts).
        ...(job.kind === 'upscale' || job.kind === 'removebg' ? { intent: job.kind } : {}),
        label: FROM_YOUR_PHONE,
      })
    },
    setGallerySize: (job, index, size) => createStoreRef?.getState().updateGalleryItem(`${job.id}-${index}`, size),
    watchEngine: (onSignal) => {
      const offs: (() => void)[] = []
      void import('../api/vram-handoff').then(({ onHandoff }) => {
        offs.push(onHandoff((d) => {
          const text = HANDOFF_TEXT[d.phase]
          if (text) onSignal(null, text)
        }))
      })
      if (tool === 'comfyui') {
        void import('../api/comfyui-ws').then(({ comfyWS }) => {
          offs.push(comfyWS.on((ev) => {
            if (ev.type === 'progress' && ev.data.max > 0) onSignal(ev.data.value / ev.data.max, `Step ${ev.data.value} of ${ev.data.max}`)
          }))
        })
      }
      return () => { for (const off of offs.splice(0)) off() }
    },
  }
}

// Read once at start so the store and the URL helper are not imported per call.
let createStoreRef: { getState: () => { isGenerating: boolean; denoise: number; addToGallery: (item: import('../stores/createStore').GalleryItem) => void; updateGalleryItem: (id: string, patch: Partial<import('../stores/createStore').GalleryItem>) => void } } | null = null
let galleryStoreRef: { getState: () => { gallery: import('../stores/createStore').GalleryItem[] } } | null = null
let galleryForRemoteRef: typeof import('./remote-create-lanes').galleryForRemote | null = null
let getImageUrlRef: ((filename: string, subfolder?: string, type?: string) => string) | null = null
let takeImageSamplingRef: typeof import('../api/vram-handoff').takeImageSampling | null = null

let started: Promise<() => void> | null = null

/** Listen for jobs from Rust for the life of the window. Once. */
export function startRemoteCreateRunner(): Promise<() => void> {
  if (!isTauri()) return Promise.resolve(() => {})
  if (started) return started
  started = (async () => {
    const [{ listen }, store, comfy, lanes, handoff, deps] = await Promise.all([
      import('@tauri-apps/api/event'), import('../stores/createStore'), import('../api/comfyui'), import('./remote-create-lanes'), import('../api/vram-handoff'), realDeps(),
    ])
    takeImageSamplingRef = handoff.takeImageSampling
    createStoreRef = store.useCreateStore
    galleryStoreRef = store.useCreateStore
    galleryForRemoteRef = lanes.galleryForRemote
    getImageUrlRef = comfy.getImageUrl
    const runner = createRemoteCreateRunner(deps)
    const off = await listen<RemoteCreateEvent>(REMOTE_CREATE_EVENT, (e) => { void runner.handle(e.payload) })
    // Rust names the Create words of a phone's status from the last answer
    // (CREATE-V2.md): it gets one at start, without a question.
    void runner.handle({ action: 'capabilities', request_id: '' })
    // A window that loads while a job runs still shows the bar.
    try {
      const snap = await backendCall<RemoteCreateEvent>('remote_create_snapshot')
      if (snap && snap.action === 'state') await runner.handle(snap)
    } catch { /* an older backend */ }
    return off
  })()
  return started
}

/** Cancel from the desktop bar. */
export function cancelRemoteCreateJob(id: string): Promise<unknown> {
  return backendCall('remote_create_cancel', { id })
}
