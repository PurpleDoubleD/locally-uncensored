/**
 * Stage 2 of Create over the desktop (lib/remote-create-lanes.ts): what each
 * engine says it can do, with a reason where it cannot, how the Mac lanes call
 * the Create functions, and which gallery entries a phone may see. The
 * engines are stand ins.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mlx = {
  catalog: [] as Record<string, unknown>[],
  generate: vi.fn(),
  upscale: vi.fn(),
  cutout: vi.fn(),
}
vi.mock('../../api/mlx-image', () => ({
  listMlxImageModels: async () => mlx.catalog,
  mlxUpscalerInstalled: (c: { upscaler?: boolean; installed: boolean }[]) => c.some((m) => m.upscaler === true && m.installed),
  generateMlxImageDataUrl: (...a: unknown[]) => mlx.generate(...a),
  upscaleOnMac: (...a: unknown[]) => mlx.upscale(...a),
  cutOutOnMac: (...a: unknown[]) => mlx.cutout(...a),
  mlxDisplayName: (m: { name: string }) => `MLX ${m.name}`,
  mlxModelType: () => 'qwenimage',
}))
const macVideo = { models: [] as Record<string, unknown>[] }
vi.mock('../../api/mlx-video', async (orig) => ({
  ...((await orig()) as object),
  listVideoModels: async () => macVideo.models,
  mlxVideoStartImage: (m: { requiresImage?: boolean }) => (m.requiresImage ? 'required' : 'none'),
}))
vi.mock('../mac-memory', () => ({ macMemoryGb: async () => 48 }))
const music = { installed: false, run: vi.fn() }
vi.mock('../../api/mlx-music', () => ({
  getMusicStatus: async () => ({ installed: music.installed }),
  runMacMusic: (...a: unknown[]) => music.run(...a),
  macMusicSeconds: (s: number) => Math.min(240, Math.max(10, s)),
  MusicRunCancelled: class extends Error {},
  MAC_MUSIC_MODEL_NAME: 'ACE-Step 1.5 Turbo',
  MAC_MUSIC_MIN_SECONDS: 10,
  MAC_MUSIC_MAX_SECONDS: 240,
}))
vi.mock('../../api/vram-handoff', () => ({
  evictChatBackendsForRender: async () => null,
  restoreChatBackendsAfterRender: async () => {},
}))
vi.mock('../characters', () => ({
  listLocalCharacters: async () => [{ id: 'mlx:char_mia_zimage.safetensors', name: 'mia', triggerWord: 'mia', family: 'zimage' }],
}))
const comfy = { up: false, loras: null as string[] | null, videos: [] as { name: string }[], i2v: [] as string[] }
vi.mock('../../api/comfyui', async (orig) => ({
  // The family defaults are the Create tab's own.
  classifyModel: ((await orig()) as { classifyModel: unknown }).classifyModel,
  MODEL_TYPE_DEFAULTS: ((await orig()) as { MODEL_TYPE_DEFAULTS: unknown }).MODEL_TYPE_DEFAULTS,
  getImageModels: async () => { if (!comfy.up) throw new Error('offline'); return [{ name: 'flux.safetensors', type: 'flux' }, { name: 'v1-5-pruned-emaonly-fp16.safetensors', type: 'sd15' }] },
  getVideoModels: async () => comfy.videos,
  getUpscaleModels: async () => [],
  getAudioModels: async () => [{ name: 'ace_step.safetensors' }],
  isT2VCapable: () => true,
  isI2VModel: (n: string) => comfy.i2v.includes(n),
  listedLoras: async () => comfy.loras,
}))
const macLoras = { names: [] as string[] }
vi.mock('../../api/mlx-loras', () => ({ listMlxLoras: async () => ({ loras: macLoras.names.map((name) => ({ name })) }) }))
// The frame cap of a family as getModelCapabilities derives it (defaults x 2, at least 161).
const FRAME_CAPS: Record<string, number> = { ltx25: 241, wan: 161 }
vi.mock('../../api/comfyui-nodes', async () => {
  const { classifyModel } = await vi.importActual<typeof import('../../api/comfyui')>('../../api/comfyui')
  return {
    getAllNodeInfo: async () => ({ RMBG: {} }),
    getModelCapabilities: async (m: string) => {
      const cap = FRAME_CAPS[classifyModel(m)]
      return cap ? { frameRange: { min: 1, max: cap } } : {}
    },
  }
})

import { lorasForJob, comfyCapabilities, galleryForRemote, macCapabilities, runLaneOnMac, imageModelEntry, MAC_REASONS, COMFY_REASONS, FROM_YOUR_PHONE, SD15_NOTE, SD15_RECOMMENDED_MAX } from '../remote-create-lanes'
import { classifyModel as realClassify, MODEL_TYPE_DEFAULTS as REAL_DEFAULTS } from '../../api/comfyui'

const watch = () => ({ report: vi.fn(), signal: new AbortController().signal })
const baseJob = { id: 'job_1', prompt: 'snow', negative: '', model: null, width: 1024, height: 1024, steps: null, seed: 3, conversation_id: 'c' }

beforeEach(() => {
  mlx.catalog = []
  mlx.generate.mockReset()
  mlx.upscale.mockReset()
  mlx.cutout.mockReset()
  music.installed = false
  music.run.mockReset()
  comfy.up = false
  comfy.loras = null
  comfy.videos = []
  comfy.i2v = []
  macVideo.models = []
  macLoras.names = []
})

describe('what a Mac says it can do', () => {
  it('without packs: edit, image to image, upscale and music are unavailable with a reason, removebg always runs', async () => {
    mlx.catalog = [{ id: 'sd-turbo', name: 'SD Turbo', installed: true, editImages: 0 }]
    const caps = await macCapabilities()
    expect(caps.kinds.edit).toMatchObject({ available: false, reason: MAC_REASONS.edit })
    expect(caps.kinds['image-to-image']).toMatchObject({ available: false, reason: MAC_REASONS.edit })
    expect(caps.kinds.upscale).toMatchObject({ available: false, reason: MAC_REASONS.upscale })
    expect(caps.kinds.music).toMatchObject({ available: false, reason: MAC_REASONS.music })
    expect(caps.kinds.removebg).toMatchObject({ available: true })
    expect(caps.kinds.image?.character).toBe(false)
    expect(caps.characters).toEqual([])
  })

  it('with an edit pack, SeedVR2, music and a LoRA engine everything is there, characters included', async () => {
    mlx.catalog = [
      { id: 'qwen-image-2.1', name: 'Qwen-Image 2.1', installed: true, editImages: 4, loras: true },
      { id: 'seedvr2', name: 'SeedVR2 3B', installed: true, upscaler: true },
    ]
    music.installed = true
    const caps = await macCapabilities()
    expect(caps.kinds.edit).toMatchObject({ available: true, max_inputs: 4, models: [{ id: 'Qwen-Image 2.1' }] })
    expect(caps.kinds['image-to-image']).toMatchObject({ available: true, max_inputs: 1 })
    expect(caps.kinds.upscale?.available).toBe(true)
    expect(caps.kinds.music).toMatchObject({ available: true, duration: { min: 10, max: 240 } })
    expect(caps.kinds.image?.character).toBe(true)
    expect(caps.characters).toEqual([{ id: 'mlx:char_mia_zimage.safetensors', name: 'mia', model_family: 'zimage', trigger: 'mia' }])
  })
})

describe('the Mac lanes', () => {
  it('an edit hands every reference and the mask to the edit pack, as staged files', async () => {
    mlx.catalog = [{ id: 'qwen-image-2.1', name: 'Qwen-Image 2.1', installed: true, editImages: 4 }]
    mlx.generate.mockResolvedValue({ localPath: '/img/out.png' })
    const out = await runLaneOnMac({
      ...baseJob, kind: 'edit',
      inputs: [{ input_path: '/s/a.png', width: 800, height: 600 }, { input_path: '/s/b.png', width: 512, height: 512 }],
      mask: { input_path: '/s/m.png' },
    }, watch())
    expect(out).toContain('file://')
    const [req] = mlx.generate.mock.calls[0]
    expect(req).toMatchObject({ model: 'qwen-image-2.1', images: ['/s/a.png', '/s/b.png'], mask: '/s/m.png', seed: 3, prompt: 'snow' })
  })

  it('upscale takes the factor, removebg takes the image, a missing engine is said', async () => {
    mlx.upscale.mockResolvedValue({ localPath: '/img/up.png' })
    expect(await runLaneOnMac({ ...baseJob, kind: 'upscale', factor: 4, inputs: [{ input_path: '/s/a.png' }] }, watch())).toBe(`Error: ${MAC_REASONS.upscale}`)
    mlx.catalog = [{ id: 'seedvr2', name: 'SeedVR2 3B', installed: true, upscaler: true }]
    await runLaneOnMac({ ...baseJob, kind: 'upscale', factor: 4, inputs: [{ input_path: '/s/a.png' }] }, watch())
    expect(mlx.upscale.mock.calls[0][0]).toBe('/s/a.png')
    expect(mlx.upscale.mock.calls[0][1]).toMatchObject({ scale: 4 })
    mlx.cutout.mockResolvedValue({ localPath: '/img/cut.png' })
    expect(await runLaneOnMac({ ...baseJob, kind: 'removebg', inputs: [{ input_path: '/s/a.png' }] }, watch())).toContain('cut.png')
  })

  it('music runs with style, lyrics and length', async () => {
    music.installed = true
    music.run.mockResolvedValue({ output: '/music/t.wav' })
    const out = await runLaneOnMac({ ...baseJob, kind: 'music', lyrics: 'la\nla', duration: 30 }, watch())
    expect(out).toContain('t.wav')
    expect(music.run.mock.calls[0][0]).toEqual({ prompt: 'snow', lyrics: 'la\nla', seconds: 30, seed: 3 })
  })
})

describe('what ComfyUI says it can do', () => {
  it('while it is not running the stage 2 kinds wait with a reason', async () => {
    const caps = await comfyCapabilities()
    expect(caps.engine_ready).toBe(false)
    expect(caps.kinds.music).toMatchObject({ available: false, reason: COMFY_REASONS.offline })
  })

  it('running: RMBG and an audio model are there, no upscale model is said', async () => {
    comfy.up = true
    const caps = await comfyCapabilities()
    expect(caps.kinds.removebg?.available).toBe(true)
    expect(caps.kinds.music?.available).toBe(true)
    expect(caps.kinds.upscale).toMatchObject({ available: false, reason: COMFY_REASONS.upscale })
    expect(caps.kinds.edit?.models[0]).toEqual({ id: 'flux.safetensors', name: 'flux.safetensors' })
  })

  it('each picture model carries the size its family starts at on the desktop', async () => {
    comfy.up = true
    const caps = await comfyCapabilities()
    expect(caps.kinds.image?.models).toEqual([
      { id: 'flux.safetensors', name: 'flux.safetensors', width: 1024, height: 1024 },
      { id: 'v1-5-pruned-emaonly-fp16.safetensors', name: 'v1-5-pruned-emaonly-fp16.safetensors', width: 512, height: 512, recommended_max: SD15_RECOMMENDED_MAX, note: SD15_NOTE },
    ])
    expect(caps.kinds['image-to-image']?.models[1]).toMatchObject({ width: 512 })
  })

  it('the family is read from the name when the list does not say it', () => {
    const d = { classifyModel: realClassify, MODEL_TYPE_DEFAULTS: REAL_DEFAULTS }
    expect(imageModelEntry(d, { name: 'v1-5-pruned-emaonly-fp16.safetensors' })).toMatchObject({ width: 512, recommended_max: 768 })
    expect(imageModelEntry(d, { name: 'sd_xl_base_1.0.safetensors' })).toEqual({ id: 'sd_xl_base_1.0.safetensors', name: 'sd_xl_base_1.0.safetensors', width: 1024, height: 1024 })
  })
})

describe('the gallery a phone sees', () => {
  it('GH #272: seed, steps, CFG and LoRAs go along as far as the entry knows them, a tool has none', () => {
    const base = { type: 'image' as const, filename: 'a.png', subfolder: '', localPath: '/img/a.png', prompt: 'p', model: 'm', createdAt: 5 }
    const loras = [{ name: 'detail.safetensors', strength: 0.7 }]
    const made = galleryForRemote([
      { ...base, id: 'full', seed: 987654321, steps: 28, cfgScale: 3.5, loras },
      { ...base, id: 'zero', seed: 0, steps: 4, cfgScale: 0 },
      { ...base, id: 'unknown', seed: 0, steps: 0, cfgScale: 0 },
      { ...base, id: 'cut', seed: 5, steps: 1, cfgScale: 1, intent: 'removebg' },
    ]).map(({ seed, steps, cfg, loras: l }) => ({ seed, steps, cfg, loras: l }))
    expect(made).toEqual([
      { seed: 987654321, steps: 28, cfg: 3.5, loras },
      { seed: 0, steps: 4 },
      {},
      {},
    ])
  })

  it('only files of this machine, phone results marked', () => {
    const base = { subfolder: '', prompt: 'p', model: 'm', createdAt: 5 }
    const out = galleryForRemote([
      { ...base, id: 'a', type: 'image', filename: 'a.png', localPath: '/img/a.png', label: FROM_YOUR_PHONE },
      { ...base, id: 'b', type: 'video', filename: 'b.mp4', comfyType: 'output' },
      { ...base, id: 'c', type: 'image', filename: 'c.png', remoteUrl: 'https://cloud/c.png' },
      { ...base, id: 'd', type: 'image', filename: 'd.png', comfyType: 'input' },
    ])
    expect(out).toEqual([
      { key: 'a', media: 'image', path: '/img/a.png', prompt: 'p', model: 'm', created_at: 5, from_phone: true },
      { key: 'b', media: 'video', comfy_filename: 'b.mp4', comfy_subfolder: '', prompt: 'p', model: 'm', created_at: 5, from_phone: false },
    ])
  })
})

describe('A76 (GH #272): the LoRAs the phone can pick, and the check before a run', () => {
  it('ComfyUI: every image model lists the LoRAs that fit it; an unreadable folder lists nothing', async () => {
    comfy.up = true
    // A Z-Image character fits no FLUX model; a LoRA of unknown origin fits every model.
    comfy.loras = ['detail.safetensors', 'char_mia_zimage.safetensors']
    const caps = await comfyCapabilities()
    expect(caps.kinds.image?.models[0]).toMatchObject({ id: 'flux.safetensors', loras: ['detail.safetensors'] })
    expect(caps.kinds['image-to-image']?.models[0]).toMatchObject({ loras: ['detail.safetensors'] })
    // Edit, video and the rest keep their plain entries.
    expect(caps.kinds.edit?.models[0]).toEqual({ id: 'flux.safetensors', name: 'flux.safetensors' })
    comfy.loras = []
    expect((await comfyCapabilities()).kinds.image?.models[0]).toMatchObject({ loras: [] })
    comfy.loras = null
    expect((await comfyCapabilities()).kinds.image?.models[0]).not.toHaveProperty('loras')
  })

  it('ComfyUI: before a run the picks are checked again; a removed or unfitting one is left out', async () => {
    comfy.up = true
    comfy.loras = ['detail.safetensors', 'char_mia_zimage.safetensors']
    const picks = [{ name: 'detail.safetensors', strength: 0.7 }, { name: 'gone.safetensors', strength: 1 }, { name: 'char_mia_zimage.safetensors', strength: 1 }]
    expect(await lorasForJob('comfyui', 'flux.safetensors', picks)).toEqual([{ name: 'detail.safetensors', strength: 0.7 }])
    comfy.loras = null
    expect(await lorasForJob('comfyui', 'flux.safetensors', picks)).toEqual([])
    expect(await lorasForJob('comfyui', '', picks)).toEqual([])
  })

  it('Mac: only a model that takes LoRAs gets a list, by the names of the LoRA folder', async () => {
    mlx.catalog = [{ name: 'Z-Image Turbo', installed: true, loras: true }, { name: 'FLUX.1 schnell', installed: true }]
    macLoras.names = ['char_mia_zimage.safetensors']
    const caps = await macCapabilities()
    expect(caps.kinds.image?.models.find((m) => m.id === 'Z-Image Turbo')).toMatchObject({ loras: ['char_mia_zimage.safetensors'] })
    expect(caps.kinds.image?.models.find((m) => m.id === 'FLUX.1 schnell')).not.toHaveProperty('loras')
    expect(await lorasForJob('mlx', 'Z-Image Turbo', [{ name: 'char_mia_zimage.safetensors', strength: 0.9 }])).toEqual([{ name: 'char_mia_zimage.safetensors', strength: 0.9 }])
    expect(await lorasForJob('mlx', 'FLUX.1 schnell', [{ name: 'char_mia_zimage.safetensors', strength: 0.9 }])).toEqual([])
  })
})

describe('GH #287: each video model tells the phone how long a clip may be', () => {
  it('ComfyUI: the desktop slider, cut to what the run takes, with the length it makes by default', async () => {
    comfy.up = true
    comfy.videos = [{ name: 'minimax_h3_fp8.safetensors' }, { name: 'ltx-2.5-distilled.safetensors' }, { name: 'wan2.1_t2v_14B.safetensors' }]
    comfy.i2v = ['minimax_h3_fp8.safetensors']
    const caps = await comfyCapabilities()
    const of = (kind: 'video' | 'image-to-video', id: string) => caps.kinds[kind]?.models.find((m) => m.id === id)
    expect(of('video', 'minimax_h3_fp8.safetensors')?.frames).toEqual({ min: 5, max: 362, step: 17, default: 124, fps: 24 })
    expect(of('image-to-video', 'minimax_h3_fp8.safetensors')?.frames).toMatchObject({ max: 362, default: 124 })
    // LTX 2.5: the run and the desktop slider end at 241 (lib/video-length).
    expect(of('video', 'ltx-2.5-distilled.safetensors')?.frames).toMatchObject({ min: 9, max: 241, step: 8, default: 121 })
    expect(of('video', 'wan2.1_t2v_14B.safetensors')?.frames).toMatchObject({ min: 1, max: 81, step: 4, default: 81, fps: 16 })
    // A picture model has no length.
    expect(caps.kinds.image?.models[0]).not.toHaveProperty('frames')
  })

  it('Mac: the Length slider of the model, as long as this Mac allows', async () => {
    mlx.catalog = []
    macVideo.models = [
      { id: 'ltx-2', name: 'LTX-2 distilled', family: 'ltx_2', installed: true, fps: 24, defaultFrames: 121 },
      { id: 'wan-2', name: 'Wan 2.2 5B', family: 'wan_2', installed: true, fps: 24, defaultFrames: 121, requiresImage: true },
    ]
    const caps = await macCapabilities()
    expect(caps.kinds.video?.models[0]).toEqual({ id: 'LTX-2 distilled', name: 'LTX-2 distilled', frames: { min: 9, max: 241, step: 8, default: 121, fps: 24 } })
    expect(caps.kinds['image-to-video']?.models.find((m) => m.id === 'Wan 2.2 5B')?.frames).toEqual({ min: 9, max: 117, step: 4, default: 117, fps: 24 })
  })
})
