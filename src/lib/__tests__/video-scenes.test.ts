/**
 * W46 (3.1.4): long videos made of scenes. The plan, the progress and the
 * time left, the run on ComfyUI (one prompt per scene, no first picture as
 * padding) and the run on the Mac (last frame as the next start, one joined
 * clip in the gallery).
 *
 * Run: npx vitest run src/lib/__tests__/video-scenes.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  MAX_SCENES, advanceSceneRun, macSceneFrames, planScenes, sceneBars, sceneFrameBounds, sceneFrameList, sceneOverall, scenePrompts,
  sceneRemaining, sceneSecondsOf, startSceneRun,
} from '../video-scenes'
import { longVideoRequest, runLongVideo, type ClipItem, type LongVideoAsk } from '../long-video-run'
import { MacScenesStopped, runMacScenes, type MacClipItem, type MacSceneDeps } from '../mac-scenes-run'
import { LONG_SECONDS_CAP } from '../long-video'

describe('planScenes: one section per scene, on the family grid', () => {
  it('Wan: the first scene as asked, every later one with the overlap on top', () => {
    const p = planScenes('wan', [49, 49, 49], 16)!
    expect(p.sections).toEqual([49, 57, 57])
    expect(p.overlap).toBe(5)
    // 49 + 2 * (57 - 5)
    expect(p.totalFrames).toBe(153)
    for (const f of p.sections) expect((f - 1) % 4).toBe(0)
  })

  it('never runs a section past what the model learned', () => {
    for (const [type, native] of [['wan', 81], ['wan22', 121], ['ltx25', 241]] as const) {
      const p = planScenes(type, [999, 999, 999, 999])!
      for (const f of p.sections) expect(f).toBeLessThanOrEqual(native)
    }
    expect(planScenes('wan', [81, 81], 16)!.sections).toEqual([73, 81])
    expect(planScenes('ltx25', [241, 241], 24)!.sections).toEqual([217, 241])
  })

  it('a family that cannot continue, or one scene, is no plan', () => {
    expect(planScenes('hunyuan', [49, 49, 49])).toBeNull()
    expect(planScenes('wan', [49])).toBeNull()
  })

  it('six scenes stay within the length the sections were proven to', () => {
    expect(planScenes('wan', Array(MAX_SCENES).fill(81), 16)!.seconds).toBeLessThanOrEqual(LONG_SECONDS_CAP)
  })

  it('the Mac clip loses one frame per later scene in the join', () => {
    expect(macSceneFrames([49, 49, 49])).toBe(145)
    expect(macSceneFrames([49])).toBe(49)
    expect(macSceneFrames([25, 49])).toBe(73)
  })

  it('every scene runs at its own length; 0 follows the slider', () => {
    // 2 s and 4 s at 16 fps, the third at the slider's 49 frames.
    const frames = sceneFrameList(3, [2, 4, 0], 49, 16)
    expect(frames).toEqual([33, 65, 49])
    const p = planScenes('wan', frames, 16)!
    // A later scene renders its overlap too, on the grid: 65 + 5 → 73.
    expect(p.sections).toEqual([33, 73, 57])
    expect(p.totalFrames).toBe(33 + 68 + 52)
    expect(sceneFrameList(2, [], 49, 16)).toEqual([49, 49])
  })

  it('the length slider of a scene stays inside what fits', () => {
    expect(sceneFrameBounds('wan')).toEqual({ min: 5, max: 73 })
    expect(sceneSecondsOf(73, 16)).toBe(4.5)
    expect(sceneFrameBounds('hunyuan')).toBeNull()
  })

  it('an empty later scene repeats the words before it', () => {
    expect(scenePrompts(' a fox in snow ', ['', 'the fox jumps', ' '])).toEqual(['a fox in snow', 'a fox in snow', 'the fox jumps', 'the fox jumps'])
  })
})

describe('progress: a bar per scene, the whole clip, the time left', () => {
  const t0 = 1_000_000
  it('bars fill scene by scene and the whole clip follows', () => {
    let run = startSceneRun(4, 20, t0)
    expect(sceneBars(run, 50)).toEqual([50, 0, 0, 0])
    expect(sceneOverall(run, 50)).toBe(12.5)
    run = advanceSceneRun(run, 2, t0 + 60_000)
    expect(sceneBars(run, 25)).toEqual([100, 100, 25, 0])
    expect(sceneOverall(run, 25)).toBeCloseTo(56.25)
    expect(sceneBars(run, 140)).toEqual([100, 100, 100, 0])
  })

  it('no time before there is anything to go on', () => {
    const run = startSceneRun(3, 15, t0)
    expect(sceneRemaining(run, 0, t0 + 5_000)).toBeNull()
    expect(sceneRemaining(run, 4, t0 + 5_000)).toBeNull()
  })

  it('from the running scene alone, then from the finished ones', () => {
    let run = startSceneRun(3, 15, t0)
    // 25 % in 30 s: 90 s left of this scene, 2 more of 120 s each.
    expect(sceneRemaining(run, 25, t0 + 30_000)).toBe(330)
    run = advanceSceneRun(run, 1, t0 + 100_000)
    expect(run.durations).toEqual([100_000])
    // Just started: one scene of 100 s still to come after this one.
    expect(sceneRemaining(run, 0, t0 + 100_000)).toBe(200)
    expect(sceneRemaining(run, 50, t0 + 150_000)).toBe(150)
  })

  it('a percent outside the sampler does not count, so the time does not grow while a model loads', () => {
    let run = startSceneRun(3, 15, t0)
    expect(sceneRemaining(run, 10, t0 + 60_000, false)).toBeNull()
    run = advanceSceneRun(run, 1, t0 + 100_000)
    // 40 s into a scene of 100 s on average, still loading: 60 s + 100 s.
    expect(sceneRemaining(run, 10, t0 + 140_000, false)).toBe(160)
  })

  it('a step that is told twice does not count a scene twice', () => {
    const run = advanceSceneRun(startSceneRun(3, 15, t0), 1, t0 + 10)
    expect(advanceSceneRun(run, 1, t0 + 20)).toBe(run)
  })
})

describe('longVideoRequest with scenes', () => {
  const ask = (over: Partial<LongVideoAsk> = {}): LongVideoAsk => ({
    mode: 'video', intent: 'video', model: 'Wan2.2-T2V-A14B-HighNoise-Q4_K_S.gguf', type: 'wan',
    installed: ['Wan2.2-T2V-A14B-HighNoise-Q4_K_S.gguf', 'Wan2.2-I2V-A14B-HighNoise-Q4_K_S.gguf'],
    longVideoSeconds: 0, longVideoMode: 'one-pass', fps: 16, frames: 49, extendClip: null, ...over,
  })

  it('makes one section per scene with its prompt, whatever Length and Made as say', () => {
    const r = longVideoRequest(ask({ scenes: ['a', 'b', 'c'], longVideoSeconds: 15 }))!
    const own = longVideoRequest(ask({ scenes: ['a', 'b'], sceneSeconds: [2, 4] }))!
    if (own.kind === 'sections') expect(own.plan.sections).toEqual([33, 73])
    expect(r.kind).toBe('sections')
    if (r.kind !== 'sections') return
    expect(r.plan.sections).toEqual([49, 57, 57])
    expect(r.start.scenePrompts).toEqual(['a', 'b', 'c'])
    expect(r.start.continueModel).toBe('Wan2.2-I2V-A14B-HighNoise-Q4_K_S.gguf')
  })

  it('Animate starts from the picture and goes on in scenes', () => {
    const r = longVideoRequest(ask({ intent: 'animate', model: 'Wan2.2-I2V-A14B-HighNoise-Q4_K_S.gguf', scenes: ['a', 'b'] }))!
    expect(r.kind).toBe('sections')
  })

  it('without an image to video model it says what to install', () => {
    const r = longVideoRequest(ask({ installed: ['Wan2.2-T2V-A14B-HighNoise-Q4_K_S.gguf'], scenes: ['a', 'b'] }))!
    expect(r.kind).toBe('error')
    if (r.kind === 'error') expect(r.message).toMatch(/make it one scene/)
  })

  it('one scene is an ordinary run', () => {
    expect(longVideoRequest(ask({ scenes: ['a'] }))).toBeNull()
  })
})

describe('runLongVideo with scenes (ComfyUI)', () => {
  it('runs each scene with its words, says Scene, and pads grey', async () => {
    let gallery: ClipItem[] = []
    const calls: Array<{ override: Record<string, unknown>; opts: { stepLabel: string; continueFrom?: { anchor?: boolean } } }> = []
    const steps: number[] = []
    let n = 0
    const plan = planScenes('wan', [49, 49, 49], 16)!
    await runLongVideo(plan, { firstModel: 'T2V', continueModel: 'I2V', scenePrompts: ['a fox', 'it jumps', 'it sleeps'] }, {
      run: async (override, opts) => {
        calls.push({ override, opts })
        n++
        gallery = [{ id: `v${n}`, type: 'video', filename: `out_${n}.mp4` }, ...gallery]
      },
      gallery: () => gallery,
      error: () => null,
      fetchBlob: async () => new Blob(['x']),
      upload: async (_b, name) => name,
      remove: (id) => { gallery = gallery.filter((g) => g.id !== id) },
      aborted: () => false,
      onStep: (i) => steps.push(i),
    })
    expect(calls.map((c) => c.override.prompt)).toEqual(['a fox', 'it jumps', 'it sleeps'])
    expect(calls.map((c) => c.opts.stepLabel)).toEqual(['Scene 1 of 3', 'Scene 2 of 3', 'Scene 3 of 3'])
    expect(calls[1].opts.continueFrom?.anchor).toBe(false)
    expect(steps).toEqual([0, 1, 2])
    expect(gallery).toHaveLength(1)
  })

  it('sections of one long prompt keep their prompt and their padding', async () => {
    let gallery: ClipItem[] = []
    const calls: Array<{ override: Record<string, unknown>; opts: { stepLabel: string; continueFrom?: { anchor?: boolean } } }> = []
    let n = 0
    await runLongVideo({ sections: [81, 81], overlap: 5, totalFrames: 157, seconds: 9.8, fps: 16 }, { firstModel: 'T', continueModel: 'I' }, {
      run: async (override, opts) => { calls.push({ override, opts }); n++; gallery = [{ id: `v${n}`, type: 'video' }, ...gallery] },
      gallery: () => gallery, error: () => null, fetchBlob: async () => new Blob(['x']), upload: async (_b, name) => name,
      remove: () => {}, aborted: () => false,
    })
    expect(calls[1].override.prompt).toBeUndefined()
    expect(calls[1].opts.continueFrom?.anchor).toBeUndefined()
    expect(calls[1].opts.stepLabel).toBe('Section 2 of 2')
  })
})

describe('runMacScenes: last frame as the next start, one joined clip', () => {
  function fake(opts: { failAt?: number; joinFails?: boolean; stopAfter?: number } = {}) {
    let gallery: MacClipItem[] = [{ id: 'old', type: 'video', localPath: '/v/old.mp4' }]
    const calls: Array<{ override: Record<string, unknown>; label: string }> = []
    const frames: string[] = []
    const joined: string[][] = []
    let error: string | null = null
    let n = 0
    const deps: MacSceneDeps = {
      run: async (override, o) => {
        calls.push({ override, label: o.stepLabel })
        n++
        if (opts.failAt === n) { error = 'The engine stopped'; return }
        gallery = [{ id: `s${n}`, type: 'video', localPath: `/v/s${n}.mp4`, dataUrl: `blob:s${n}` }, ...gallery]
      },
      gallery: () => gallery,
      error: () => error,
      lastFrame: async (item) => { frames.push(item.id); return { filename: `/v/start-${item.id}.png`, url: 'blob:f', width: 768, height: 512 } },
      join: async (paths) => { if (opts.joinFails) throw new Error('ffmpeg said no'); joined.push(paths); return '/v/scenes.mp4' },
      addJoined: async (path) => { gallery = [{ id: 'joined', type: 'video', localPath: path }, ...gallery] },
      remove: (id) => { gallery = gallery.filter((g) => g.id !== id) },
      aborted: () => opts.stopAfter !== undefined && n >= opts.stopAfter,
    }
    return { deps, calls, frames, joined, gallery: () => gallery }
  }

  it('each later scene animates the last frame of the one before; the join replaces the scenes', async () => {
    const f = fake()
    await runMacScenes(['a fox', 'it jumps', 'it sleeps'], f.deps, [25, 49, 33])
    expect(f.calls.map((c) => c.override.prompt)).toEqual(['a fox', 'it jumps', 'it sleeps'])
    expect(f.calls.map((c) => c.override.frames)).toEqual([25, 49, 33])
    expect(f.calls[0].override.source).toBeUndefined()
    expect(f.calls[1].override).toMatchObject({ videoSubMode: 'i2v', source: { filename: '/v/start-s1.png' } })
    expect(f.frames).toEqual(['s1', 's2'])
    expect(f.joined).toEqual([['/v/s1.mp4', '/v/s2.mp4', '/v/s3.mp4']])
    expect(f.gallery().map((g) => g.id)).toEqual(['joined', 'old'])
    expect(f.calls.map((c) => c.label)).toEqual(['Scene 1 of 3', 'Scene 2 of 3', 'Scene 3 of 3'])
  })

  it('a failed scene after two good ones still leaves them joined, then says why', async () => {
    const f = fake({ failAt: 3 })
    await expect(runMacScenes(['a', 'b', 'c'], f.deps)).rejects.toThrow('The engine stopped')
    expect(f.joined).toEqual([['/v/s1.mp4', '/v/s2.mp4']])
  })

  it('a stop after one scene keeps that one scene as it is', async () => {
    const f = fake({ stopAfter: 1 })
    await expect(runMacScenes(['a', 'b', 'c'], f.deps)).rejects.toThrow(MacScenesStopped)
    expect(f.joined).toEqual([])
    expect(f.gallery().map((g) => g.id)).toEqual(['s1', 'old'])
  })

  it('a failed join keeps every scene in the gallery and says so', async () => {
    const f = fake({ joinFails: true })
    await expect(runMacScenes(['a', 'b'], f.deps)).rejects.toThrow(/one by one; joining them failed: ffmpeg said no/)
    expect(f.gallery().map((g) => g.id)).toEqual(['s2', 's1', 'old'])
  })
})
