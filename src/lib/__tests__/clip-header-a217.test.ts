/**
 * A217, issue #498: Create, Scene turned away an MP4 that plays everywhere
 * else, because the Linux window had no decoder for its picture. Length and
 * size stand in the file's header and need none (lib/clip-header). The
 * fixtures were made with ffmpeg; the expected numbers are ffprobe's.
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clipHeaderFacts } from '../clip-header'
import { clipFacts, clipSeconds, type ClipFramesDeps } from '../clip-frames'

const fixture = (name: string) => new Blob([readFileSync(join(__dirname, '../../../e2e/fixtures', name))])

// ── small files written here, for what the fixtures do not show ──

const text = (s: string) => [...s].map((c) => c.charCodeAt(0))
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
const box = (name: string, ...body: number[][]) => { const b = body.flat(); return [...u32(b.length + 8), ...text(name), ...b] }
const zeros = (n: number) => Array<number>(n).fill(0)
const FLAT = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000]
const TURNED = [0, 0x10000, 0, 0xffff0000, 0, 0, 0, 0, 0x40000000]

const track = (kind: string, width: number, height: number, matrix = FLAT) => box('trak',
  box('tkhd', zeros(40), matrix.flatMap(u32), u32(width * 65536), u32(height * 65536)),
  box('mdia', box('hdlr', zeros(8), text(kind), zeros(12))))
const mvhd = (scale: number, length: number) => box('mvhd', zeros(12), u32(scale), u32(length), zeros(80))
const mp4 = (...boxes: number[][]) => new Blob([new Uint8Array([...box('ftyp', text('isom'), zeros(4)), ...boxes.flat()])])

describe('the header of an MP4 or MOV', () => {
  it('a clip no window here decodes still says how long and how large it is', async () => {
    const facts = await clipHeaderFacts(fixture('scene-not-decodable.mp4'))
    expect(facts).toMatchObject({ width: 320, height: 180 })
    expect(facts!.seconds).toBeCloseTo(3, 1)
  })

  it('a phone clip stored on its side counts as standing', async () => {
    expect(await clipHeaderFacts(mp4(box('moov', mvhd(1000, 4500), track('vide', 1920, 1080, TURNED))))).toEqual({ seconds: 4.5, width: 1080, height: 1920 })
  })

  it('the sound track before the picture does not count, nor does the order of the file', async () => {
    const moov = box('moov', mvhd(600, 1200), track('soun', 0, 0), track('vide', 640, 360))
    expect(await clipHeaderFacts(mp4(box('mdat', zeros(5000)), moov))).toEqual({ seconds: 2, width: 640, height: 360 })
  })

  it('a clip in fragments has its length in mehd, and without one it says nothing', async () => {
    const mehd = box('mvex', box('mehd', zeros(4), u32(7000)))
    expect(await clipHeaderFacts(mp4(box('moov', mvhd(1000, 0), track('vide', 640, 360), mehd)))).toEqual({ seconds: 7, width: 640, height: 360 })
    expect(await clipHeaderFacts(mp4(box('moov', mvhd(1000, 0), track('vide', 640, 360))))).toBeNull()
  })
})

it('the header of a WebM', async () => {
  const facts = await clipHeaderFacts(fixture('scene-chain.webm'))
  expect(facts!.seconds).toBeGreaterThan(0.5)
  expect(facts!.width).toBeGreaterThan(facts!.height)
})

it('a file that is no video, sound alone, or cut off says nothing and ends', async () => {
  const whole = new Uint8Array(await fixture('scene-not-decodable.mp4').arrayBuffer())
  const cut = [0, 7, 40, whole.length - 200].map((n) => new Blob([whole.slice(0, n)]))
  const lying = mp4([...u32(0x7fffffff), ...text('moov'), ...zeros(40)])
  const still = mp4([...u32(3), ...text('free')])
  for (const clip of [new Blob(['not a video at all, only text']), mp4(box('moov', mvhd(1000, 1000), track('soun', 0, 0))), lying, still, ...cut]) {
    expect(await clipHeaderFacts(clip)).toBeNull()
  }
  // Every byte turned over, one after the other: an answer or null, never an error.
  for (let at = 0; at < whole.length; at += 97) {
    const broken = whole.slice()
    broken[at] ^= 0xff
    await expect(clipHeaderFacts(new Blob([broken]))).resolves.toBeDefined()
  }
})

describe('Scene, Swap and Motion', () => {
  const noDecoder = vi.fn(() => Promise.reject(new Error('This video could not be read.')))
  const deps = (clip: Blob): ClipFramesDeps => ({
    fetchClip: async () => clip,
    outside: vi.fn(), toJpeg: vi.fn(),
    outsidePossible: () => false,
    probe: vi.fn(),
    header: clipHeaderFacts,
  })

  it('know the clip without the window and without ffmpeg', async () => {
    const d = deps(fixture('scene-not-decodable.mp4'))
    expect(await clipFacts('blob:clip', noDecoder, d)).toMatchObject({ width: 320, height: 180 })
    expect(await clipSeconds('blob:clip', async () => undefined, d)).toBeCloseTo(3, 1)
    expect(noDecoder).not.toHaveBeenCalled()
  })

  it('ask the window when the header says nothing', async () => {
    const own = { seconds: 3, width: 640, height: 360 }
    expect(await clipFacts('blob:clip', async () => own, deps(new Blob(['?'])))).toBe(own)
  })
})
