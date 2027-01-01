// @vitest-environment jsdom
/**
 * Issue #286, the rest: on Linux the window (WebKitGTK, the AppImage's
 * GStreamer without an H.264 decoder) cannot even load an MP4. Extend got its
 * last frame from ffmpeg in the desktop app; the 3D tab's "From video", "Use
 * frames for a character" and the first frame for Swap Character and Scene
 * still read frames only through a video element and failed the same way.
 * They now fall back to the desktop app too (lib/clip-frames).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { clipFacts, clipFirstFrame, clipFrameAt, clipFramesAcross, clipSeconds, type ClipFramesDeps } from '../clip-frames'
import { framesAcrossVideo } from '../video-frames'

afterEach(() => vi.restoreAllMocks())

/** A video element as WebKitGTK gives it on Linux without an H.264 decoder:
 *  setting the source ends in "error", never in "loadeddata". */
function videoWithoutDecoder(): HTMLVideoElement {
  const target = new EventTarget()
  return {
    muted: false, preload: '', playsInline: false,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    removeAttribute: () => {}, load: () => {},
    set src(_url: string) { queueMicrotask(() => target.dispatchEvent(new Event('error'))) },
  } as unknown as HTMLVideoElement
}

function linuxWindow() {
  const real = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => (tag === 'video' ? videoWithoutDecoder() : real(tag))) as typeof document.createElement)
}

const clip = new Blob([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])], { type: 'video/mp4' })
const png = (n: number) => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, n])], { type: 'image/png' })
const jpegOf = async (p: Blob) => new Blob([new Uint8Array([0xff, 0xd8, (await p.arrayBuffer()).byteLength])], { type: 'image/jpeg' })

function deps(over: Partial<ClipFramesDeps> = {}): ClipFramesDeps & { outside: ReturnType<typeof vi.fn>; toJpeg: ReturnType<typeof vi.fn> } {
  return {
    fetchClip: vi.fn(async () => clip),
    outside: vi.fn(async (_c: Blob, pick: { even?: number }) => Array.from({ length: pick.even ?? 1 }, (_, i) => png(i))),
    outsidePossible: () => true,
    toJpeg: vi.fn(async (p: Blob, maxSide?: number) => ({ blob: await jpegOf(p), width: maxSide ? 2048 : 1280, height: maxSide ? 1152 : 720 })),
    probe: vi.fn(async () => ({ seconds: 6.5, width: 720, height: 1280 })),
    // The clip here is eight bytes long, its header says nothing.
    header: vi.fn(async () => null),
    ...over,
  } as never
}

describe('frames across a clip on Linux (3D "From video", frames for a character)', () => {
  it('the window alone fails the way the issue reports it', async () => {
    linuxWindow()
    await expect(framesAcrossVideo('blob:clip', 8)).rejects.toThrow('Could not load the video.')
  })

  it('a clip the window cannot decode gets its frames from the desktop app, as JPEGs, one by one', async () => {
    linuxWindow()
    const d = deps()
    const seen: number[] = []
    const frames = await clipFramesAcross('blob:clip', 8, { onFrame: (_f, i) => seen.push(i) }, d)
    expect(d.fetchClip).toHaveBeenCalledWith('blob:clip')
    expect(d.outside).toHaveBeenCalledWith(clip, { even: 8 })
    expect(frames).toHaveLength(8)
    expect(frames.every((f) => f.type === 'image/jpeg')).toBe(true)
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('a clip whose sound plays but whose picture the window cannot decode goes there too (Windows, A191)', async () => {
    const target = new EventTarget()
    const real = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => (tag !== 'video' ? real(tag) : {
      muted: false, preload: '', playsInline: false, videoWidth: 0, videoHeight: 0, duration: 4, readyState: 4,
      addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
      removeAttribute: () => {}, load: () => {},
      set src(_u: string) { queueMicrotask(() => target.dispatchEvent(new Event('loadeddata'))) },
    })) as typeof document.createElement)
    const d = deps()
    expect(await clipFramesAcross('blob:clip', 8, {}, d)).toHaveLength(8)
    expect(d.outside).toHaveBeenCalledWith(clip, { even: 8 })
  })

  it('asks for a count inside the range the window takes too', async () => {
    linuxWindow()
    const d = deps()
    await clipFramesAcross('blob:clip', 99, {}, d)
    expect(d.outside).toHaveBeenCalledWith(clip, { even: 20 })
  })

  it('a clip the window plays never goes to the desktop app', async () => {
    const d = deps()
    const own = [new Blob(['a'], { type: 'image/jpeg' })]
    expect(await clipFramesAcross('blob:clip', 8, {}, d, async () => own)).toBe(own)
    expect(d.outside).not.toHaveBeenCalled()
  })

  it('a window that gave frames and then failed keeps its own error', async () => {
    const d = deps()
    const half: typeof framesAcrossVideo = async (_u, _n, o) => {
      o?.onFrame?.(new Blob(['a']), 0)
      throw new Error('Could not move through the video.')
    }
    await expect(clipFramesAcross('blob:clip', 8, {}, d, half)).rejects.toThrow('Could not move through the video.')
    expect(d.outside).not.toHaveBeenCalled()
  })

  it('without the desktop app (browser, phone) the window error stays', async () => {
    linuxWindow()
    const d = deps({ outsidePossible: () => false })
    await expect(clipFramesAcross('blob:clip', 8, {}, d)).rejects.toThrow('Could not load the video.')
    expect(d.outside).not.toHaveBeenCalled()
  })

  it('when the desktop app cannot read it either, its own reason is shown', async () => {
    linuxWindow()
    const d = deps({ outside: () => Promise.reject('this video does not play in the app window here, and there is no ffmpeg to read it. Install ffmpeg, then pick the clip again.') })
    await expect(clipFramesAcross('blob:clip', 8, {}, d)).rejects.toThrow('Install ffmpeg, then pick the clip again.')
  })

  it('a stopped take asks nothing and keeps nothing more', async () => {
    linuxWindow()
    const stop = new AbortController()
    stop.abort()
    const d = deps()
    await expect(clipFramesAcross('blob:clip', 8, { signal: stop.signal }, d)).rejects.toThrow()
    expect(d.outside).not.toHaveBeenCalled()
  })
})

describe('one frame of a clip on Linux', () => {
  it('"Add this frame" takes the moment the player stands at', async () => {
    const d = deps()
    const frame = await clipFrameAt('blob:clip', 2.5, new Error('The video has no picture yet.'), d)
    expect(d.outside).toHaveBeenCalledWith(clip, { at: 2.5 })
    expect(frame.type).toBe('image/jpeg')
  })

  it('without the desktop app the player error stays', async () => {
    const d = deps({ outsidePossible: () => false })
    await expect(clipFrameAt('blob:clip', 1, new Error('The video has no picture yet.'), d)).rejects.toThrow('no picture yet')
  })

  it('Swap Character and Scene get the first frame, at most 2048 pixels on the long side', async () => {
    const d = deps()
    const inWindow = vi.fn(() => Promise.reject(new Error('Could not read the first frame of your video.')))
    const first = await clipFirstFrame('blob:clip', 2048, inWindow, d)
    expect(d.outside).toHaveBeenCalledWith(clip, { at: 0 })
    expect(d.toJpeg).toHaveBeenCalledWith(expect.any(Blob), 2048)
    expect(first).toMatchObject({ width: 2048, height: 1152 })
    expect(first.url.startsWith('data:image/jpeg;base64,')).toBe(true)
  })

  it('a first frame the window reads never goes to the desktop app', async () => {
    const d = deps()
    const own = { url: 'data:image/jpeg;base64,AA==', width: 10, height: 10 }
    expect(await clipFirstFrame('blob:clip', 2048, async () => own, d)).toBe(own)
    expect(d.outside).not.toHaveBeenCalled()
  })
})

describe('length and size of a clip on Linux (Scene, Swap, Motion)', () => {
  const unreadable = () => Promise.reject(new Error('This video could not be read. Try an MP4, MOV or WebM.'))

  it('Scene gets length and size from the desktop app when the window cannot read them', async () => {
    const d = deps()
    expect(await clipFacts('blob:clip', unreadable, d)).toEqual({ seconds: 6.5, width: 720, height: 1280 })
    expect(d.probe).toHaveBeenCalledWith(clip)
  })

  it('a clip the window reads never goes to the desktop app', async () => {
    const d = deps()
    const own = { seconds: 3, width: 1920, height: 1080 }
    expect(await clipFacts('blob:clip', async () => own, d)).toBe(own)
    expect(d.probe).not.toHaveBeenCalled()
  })

  it('without the desktop app the window error stays, with it the app gives its own reason', async () => {
    await expect(clipFacts('blob:clip', unreadable, deps({ outsidePossible: () => false }))).rejects.toThrow('could not be read')
    await expect(clipFacts('blob:clip', unreadable, deps({ probe: () => Promise.reject('ffmpeg could not tell how long this video is.') })))
      .rejects.toThrow('ffmpeg could not tell how long this video is.')
  })

  it('the length of a Swap or Motion clip comes from the app when the window says nothing', async () => {
    const d = deps()
    expect(await clipSeconds('blob:clip', async () => undefined, d)).toBe(6.5)
    expect(await clipSeconds('blob:clip', async () => 4, d)).toBe(4)
    expect(d.probe).toHaveBeenCalledTimes(1)
  })

  it('a clip on a server is never downloaded just for its length, and a failed read stays unknown', async () => {
    const d = deps()
    expect(await clipSeconds('https://cdn.example/clip.mp4', async () => undefined, d)).toBeUndefined()
    expect(d.fetchClip).not.toHaveBeenCalled()
    expect(d.header).not.toHaveBeenCalled()
    expect(await clipSeconds('blob:clip', async () => undefined, deps({ probe: () => Promise.reject('no ffmpeg') }))).toBeUndefined()
    expect(await clipSeconds('blob:clip', async () => undefined, deps({ outsidePossible: () => false }))).toBeUndefined()
  })
})

describe('every place that takes frames out of a video has the way out', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return n === '__tests__' ? [] : files(p)
    return /\.tsx?$/.test(n) ? [p] : []
  })
  const desktop = files(join(__dirname, '../../components'))

  it('no desktop component reads frames through a bare video element', () => {
    for (const f of desktop) {
      const src = readFileSync(f, 'utf8')
      expect(/\bframesAcrossVideo\(/.test(src), f).toBe(false)
    }
  })

  it('the 3D tab, the character window and the first frame go through lib/clip-frames', () => {
    const at = (p: string) => readFileSync(join(__dirname, '../../components/create/experimental', p), 'utf8')
    expect(at('ThreeDControls.tsx')).toMatch(/clipFramesAcross\(/)
    expect(at('SaveCharacterModal.tsx')).toMatch(/clipFramesAcross\(/)
    expect(at('SaveCharacterModal.tsx')).toMatch(/clipFrameAt\(/)
    expect(at('SwapFrameSteps.tsx')).toMatch(/clipFirstFrame\(url, maxSide, firstFrameInWindow\)/)
  })

  it('Scene and the length of a Swap or Motion clip go through lib/clip-frames too', () => {
    const at = (p: string) => readFileSync(join(__dirname, '../../components/create/experimental', p), 'utf8')
    expect(at('SceneControls.tsx')).toMatch(/clipFacts\(url, readClipInWindow\)/)
    expect(at('useStudioPrice.ts')).toMatch(/clipSeconds\(url, \(u\) => secondsInWindow\(u, kind\)\)/)
  })
})
