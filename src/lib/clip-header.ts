/**
 * Length and size of a clip out of its own header (A217, issue #498).
 *
 * An MP4, MOV or WebM says in plain numbers how long it is and how large its
 * picture is. No decoder is needed to read that, so it works the same in
 * every window on every system: Create, Scene turned away good videos on
 * Linux only because its window had no decoder for their picture.
 *
 * Only the header is read, in slices, never the pictures. Whatever is not
 * understood (a recording without a length, a damaged file, another
 * container) answers null, and the caller asks the window or the app
 * (lib/clip-frames). The file is untrusted: every size is checked against
 * the bytes that are there.
 */
import type { ClipFacts } from '../api/video-frames-ffmpeg'

/** Largest header read into memory. A long phone clip has a few MB. */
const MAX_HEADER = 64 * 1024 * 1024
/** Most top-level parts looked at before giving up. */
const MAX_PARTS = 10_000

export async function clipHeaderFacts(clip: Blob): Promise<ClipFacts | null> {
  try {
    const head = await viewOf(clip, 0, 12)
    if (head.byteLength < 12) return null
    const found = head.getUint32(0) === EBML ? await webmFacts(clip) : await mp4Facts(clip)
    return found && found.seconds > 0 && Number.isFinite(found.seconds) && found.width > 0 && found.height > 0 ? found : null
  } catch {
    return null
  }
}

async function viewOf(clip: Blob, from: number, size: number): Promise<DataView> {
  return new DataView(await clip.slice(from, from + size).arrayBuffer())
}

// ── MP4 and MOV: boxes of a length, a four letter name and a body ──

const nameAt = (v: DataView, at: number) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3))

interface Box { name: string; body: DataView }

/** The boxes inside `v`, in order. */
function boxesIn(v: DataView): Box[] {
  const out: Box[] = []
  let at = 0
  while (at + 8 <= v.byteLength) {
    let size = v.getUint32(at)
    let head = 8
    if (size === 1) {
      if (at + 16 > v.byteLength) break
      size = Number(v.getBigUint64(at + 8))
      head = 16
    } else if (size === 0) size = v.byteLength - at
    if (size < head || at + size > v.byteLength) break
    out.push({ name: nameAt(v, at + 4), body: new DataView(v.buffer, v.byteOffset + at + head, size - head) })
    at += size
  }
  return out
}

const inside = (v: DataView | undefined, name: string): DataView | undefined => (v ? boxesIn(v).find((b) => b.name === name)?.body : undefined)

async function mp4Facts(clip: Blob): Promise<ClipFacts | null> {
  const moov = await movieHeader(clip)
  const mvhd = inside(moov, 'mvhd')
  if (!moov || !mvhd) return null
  const long = mvhd.getUint8(0) === 1
  const scale = mvhd.getUint32(long ? 20 : 12)
  const whole = long ? mvhd.getBigUint64(24) : BigInt(mvhd.getUint32(16))
  // All bits set means "not known"; a clip in fragments says 0 here and its
  // length in mehd, if at all.
  const unknown = whole === 0n || whole === (long ? 0xffffffffffffffffn : 0xffffffffn)
  const units = unknown ? fragmentedLength(moov) : Number(whole)
  if (!scale || !units) return null
  for (const trak of boxesIn(moov).filter((b) => b.name === 'trak')) {
    const hdlr = inside(inside(trak.body, 'mdia'), 'hdlr')
    if (!hdlr || nameAt(hdlr, 8) !== 'vide') continue
    const size = trackSize(trak.body)
    if (size) return { seconds: units / scale, ...size }
  }
  return null
}

/** The `moov` box, wherever it stands: at the start, or after all pictures. */
async function movieHeader(clip: Blob): Promise<DataView | undefined> {
  let at = 0
  for (let n = 0; n < MAX_PARTS && at + 8 <= clip.size; n++) {
    const v = await viewOf(clip, at, 16)
    let size = v.getUint32(0)
    let head = 8
    if (size === 1) {
      size = Number(v.getBigUint64(8))
      head = 16
    } else if (size === 0) size = clip.size - at
    if (size < head) return undefined
    if (nameAt(v, 4) === 'moov') {
      if (size > MAX_HEADER || at + size > clip.size) return undefined
      return viewOf(clip, at + head, size - head)
    }
    at += size
  }
  return undefined
}

function fragmentedLength(moov: DataView): number {
  const mehd = inside(inside(moov, 'mvex'), 'mehd')
  if (!mehd) return 0
  return mehd.getUint8(0) === 1 ? Number(mehd.getBigUint64(4)) : mehd.getUint32(4)
}

/** The size as shown: a phone clip stored on its side with a turn of 90
 *  degrees counts as standing, as a video element reports it. */
function trackSize(trak: DataView): { width: number; height: number } | null {
  const tkhd = inside(trak, 'tkhd')
  if (!tkhd) return null
  const matrix = tkhd.getUint8(0) === 1 ? 52 : 40
  let width = Math.round(tkhd.getUint32(matrix + 36) / 65536)
  let height = Math.round(tkhd.getUint32(matrix + 40) / 65536)
  if (!width || !height) {
    // Some writers leave the track size empty: the sample entry has it too.
    const stsd = inside(inside(inside(inside(trak, 'mdia'), 'minf'), 'stbl'), 'stsd')
    if (!stsd || stsd.byteLength < 44) return null
    width = stsd.getUint16(40)
    height = stsd.getUint16(42)
  }
  const turned = Math.abs(tkhd.getInt32(matrix + 4)) > Math.abs(tkhd.getInt32(matrix))
  return turned ? { width: height, height: width } : { width, height }
}

// ── WebM: elements of an id, a length and a body, both of variable size ──

const EBML = 0x1a45dfa3
const SEGMENT = 0x18538067
const INFO = 0x1549a966
const TIME_SCALE = 0x2ad7b1
const DURATION = 0x4489
const TRACKS = 0x1654ae6b
const TRACK = 0xae
const TRACK_TYPE = 0x83
const VIDEO = 0xe0
const PIXEL_WIDTH = 0xb0
const PIXEL_HEIGHT = 0xba
const DISPLAY_WIDTH = 0x54b0
const DISPLAY_HEIGHT = 0x54ba
const DISPLAY_UNIT = 0x54b2

interface Element { id: number; start: number; size: number }

/** The element head at `at`. `size` is Infinity where the writer left it open. */
function elementAt(v: DataView, at: number): Element | null {
  if (at >= v.byteLength) return null
  const idLength = Math.clz32(v.getUint8(at)) - 23
  if (idLength > 4 || at + idLength >= v.byteLength) return null
  let id = 0
  for (let i = 0; i < idLength; i++) id = id * 256 + v.getUint8(at + i)
  const sizeAt = at + idLength
  const first = v.getUint8(sizeAt)
  const length = Math.clz32(first) - 23
  if (length > 8 || sizeAt + length > v.byteLength) return null
  let size = first & (0xff >> length)
  let open = size === 0xff >> length
  for (let i = 1; i < length; i++) {
    const b = v.getUint8(sizeAt + i)
    if (b !== 0xff) open = false
    size = size * 256 + b
  }
  return { id, start: sizeAt + length, size: open ? Infinity : size }
}

function elementsIn(v: DataView): Map<number, DataView[]> {
  const out = new Map<number, DataView[]>()
  let at = 0
  while (at < v.byteLength) {
    const el = elementAt(v, at)
    if (!el || el.start + el.size > v.byteLength) break
    const list = out.get(el.id) ?? []
    list.push(new DataView(v.buffer, v.byteOffset + el.start, el.size))
    out.set(el.id, list)
    at = el.start + el.size
  }
  return out
}

function wholeNumber(v: DataView | undefined): number | undefined {
  if (!v || v.byteLength === 0 || v.byteLength > 8) return undefined
  let n = 0
  for (let i = 0; i < v.byteLength; i++) n = n * 256 + v.getUint8(i)
  return n
}

const decimal = (v: DataView | undefined) => (v?.byteLength === 8 ? v.getFloat64(0) : v?.byteLength === 4 ? v.getFloat32(0) : undefined)

async function webmFacts(clip: Blob): Promise<ClipFacts | null> {
  let at = 0
  let seconds: number | undefined
  let size: { width: number; height: number } | undefined
  for (let n = 0; n < MAX_PARTS && at < clip.size; n++) {
    const el = elementAt(await viewOf(clip, at, 12), 0)
    if (!el) return null
    const body = at + el.start
    if (el.id === SEGMENT) {
      at = body
      continue
    }
    if (!Number.isFinite(el.size)) return null
    if (el.id === INFO || el.id === TRACKS) {
      if (el.size > MAX_HEADER || body + el.size > clip.size) return null
      const parts = elementsIn(await viewOf(clip, body, el.size))
      if (el.id === INFO) {
        const length = decimal(parts.get(DURATION)?.[0])
        if (length === undefined) return null
        seconds = (length * (wholeNumber(parts.get(TIME_SCALE)?.[0]) ?? 1_000_000)) / 1e9
      } else size = pictureSize(parts.get(TRACK) ?? [])
    }
    if (seconds !== undefined && size) return { seconds, ...size }
    at = body + el.size
  }
  return null
}

function pictureSize(tracks: DataView[]): { width: number; height: number } | undefined {
  for (const track of tracks.map(elementsIn)) {
    const video = track.get(VIDEO)?.[0]
    if (wholeNumber(track.get(TRACK_TYPE)?.[0]) !== 1 || !video) continue
    const parts = elementsIn(video)
    const number = (id: number) => wholeNumber(parts.get(id)?.[0])
    const inPixels = (number(DISPLAY_UNIT) ?? 0) === 0
    const width = (inPixels && number(DISPLAY_WIDTH)) || number(PIXEL_WIDTH)
    const height = (inPixels && number(DISPLAY_HEIGHT)) || number(PIXEL_HEIGHT)
    if (width && height) return { width, height }
  }
  return undefined
}
