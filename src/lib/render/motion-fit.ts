// GitHub #453: Wan 2.2 Animate draws the character over the skeleton of the
// driving video as it is. A figure that fills the picture over a dancer who is
// small in the video comes out broken. So LU measures both with DWPose, which
// Motion runs anyway, and places the character picture where the skeleton is.
// Only the arithmetic lives here: api/motion-fit runs the measuring,
// lib/render/motion-fit-picture draws the picture.

export interface Point { x: number; y: number }
/** The 18 body points in OpenPose order, null where DWPose saw none. */
export type Body = (Point | null)[]
export interface PoseFrame { width: number; height: number; people: Body[] }
export interface Rect { x: number; y: number; width: number; height: number }

const NOSE = 0, NECK = 1, SHOULDERS = [2, 5], HIPS = [8, 11], KNEES = [9, 12], ANKLES = [10, 13], FACE = [14, 15, 16, 17]

/** The person can come closer or walk away. The picture has to match how the
 *  clip starts, so this many frames count for the size. */
const OPENING_FRAMES = 16
/** Differences below these are left alone. */
const SAME_SIZE = 0.08
const SAME_PLACE = 0.04
/** The picture is not blown up further than this over its own pixels. */
const MAX_ENLARGE = 4

/** Reads what DWPreprocessor puts under `ui.openpose_json`. */
export function parsePose(json: unknown): PoseFrame[] {
  let raw: unknown
  try { raw = typeof json === 'string' ? JSON.parse(json) : json } catch { return [] }
  if (!Array.isArray(raw)) return []
  return raw.map((entry) => {
    const f = (entry ?? {}) as { canvas_width?: unknown; canvas_height?: unknown; people?: unknown }
    const width = Number(f.canvas_width) || 0
    const height = Number(f.canvas_height) || 0
    const people = Array.isArray(f.people) ? f.people : []
    return {
      width, height,
      people: people.map((p) => readBody((p as { pose_keypoints_2d?: unknown } | null)?.pose_keypoints_2d, width, height)).filter((b) => b.some(Boolean)),
    }
  })
}

function readBody(flat: unknown, width: number, height: number): Body {
  if (!Array.isArray(flat)) return []
  const body: Body = []
  for (let i = 0; i + 2 < flat.length && body.length < 18; i += 3) {
    const [x, y, seen] = [Number(flat[i]), Number(flat[i + 1]), Number(flat[i + 2])]
    body.push(seen > 0 && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null)
  }
  // Older versions of the node pack write shares of the frame, not pixels.
  const shares = body.some(Boolean) && body.every((p) => !p || (Math.abs(p.x) <= 2 && Math.abs(p.y) <= 2))
  return shares ? body.map((p) => p && { x: p.x * width, y: p.y * height }) : body
}

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const seen = (body: Body, ids: number[]) => ids.map((i) => body[i]).filter((p): p is Point => !!p)
const mean = (pts: Point[]): Point | null => pts.length
  ? { x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length }
  : null
const face = (body: Body) => body[NOSE] ?? mean(seen(body, FACE))

/** The mean length of a limb over the sides that are seen whole. */
function limb(body: Body, from: number[], to: number[]): number | null {
  const lengths = from.flatMap((f, side) => {
    const a = body[f], b = body[to[side]]
    return a && b ? [dist(a, b)] : []
  })
  return lengths.length ? lengths.reduce((s, v) => s + v, 0) / lengths.length : null
}

type Part = 'head' | 'torso' | 'thigh' | 'shin' | 'shoulders'
/** Lengths that stay when the arms move or a leg is lifted, unlike the box
 *  around the body. */
function lengths(body: Body): Record<Part, number | null> {
  const neck = body[NECK], hips = mean(seen(body, HIPS)), head = face(body)
  const [a, b] = SHOULDERS.map((i) => body[i])
  return {
    head: head && neck ? dist(head, neck) : null,
    torso: neck && hips ? dist(neck, hips) : null,
    thigh: limb(body, HIPS, KNEES),
    shin: limb(body, KNEES, ANKLES),
    shoulders: a && b ? dist(a, b) : null,
  }
}

const bodySize = (body: Body) => {
  const ys = body.filter((p): p is Point => !!p).map((p) => p.y)
  const xs = body.filter((p): p is Point => !!p).map((p) => p.x)
  return ys.length ? Math.hypot(Math.max(...ys) - Math.min(...ys), Math.max(...xs) - Math.min(...xs)) : 0
}
const largest = (people: Body[]): Body | null => people.reduce<Body | null>((best, b) => (!best || bodySize(b) > bodySize(best) ? b : best), null)

/** The same person through the clip: the largest one first, then whoever is
 *  nearest to where that person was. */
function followPerson(frames: PoseFrame[]): (Body | null)[] {
  let last: Point | null = null
  return frames.map((f) => {
    const at = last
    const pick = at
      ? f.people.reduce<Body | null>((best, b) => {
        const p = middle(b), q = best && middle(best)
        return p && (!q || dist(p, at) < dist(q, at)) ? b : best
      }, null)
      : largest(f.people)
    last = (pick && middle(pick)) ?? last
    return pick
  })
}
const middle = (body: Body) => body[NECK] ?? mean(body.filter((p): p is Point => !!p))

/** Upper quartile: a limb that points at the camera looks short. */
function upper(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))]
}

/** How much larger the person of the video is than the figure, over the parts
 *  seen in both. A bust against a full body compares the bust only. */
function sizeRatio(figure: Body, person: Body[]): number | null {
  const own = lengths(figure)
  const theirs = person.map(lengths)
  const sum = (parts: Part[]) => {
    let a = 0, b = 0
    for (const part of parts) {
      const l = own[part]
      const seenIn = theirs.map((t) => t[part]).filter((v): v is number => v !== null && v > 0)
      if (!l || !seenIn.length) continue
      a += l
      b += upper(seenIn)
    }
    return a > 0 && b > 0 ? b / a : null
  }
  // The head is short and tilts, so it never decides alone.
  if (sum(['torso', 'thigh', 'shin']) !== null) return sum(['head', 'torso', 'thigh', 'shin'])
  return sum(['shoulders']) !== null ? sum(['head', 'shoulders']) : null
}

/** The middle of the head and how far the hair reaches around it: the crown is
 *  about two thirds of nose to neck above the nose, the rest is for hair. */
function headOf(body: Body): { at: Point; reach: number } | null {
  const at = face(body), neck = body[NECK]
  return at && neck ? { at, reach: dist(at, neck) * 0.9 } : null
}

type Map2 = { scale: number; x: number; y: number }
const through = (m: Map2, p: Point): Point => ({ x: p.x * m.scale + m.x, y: p.y * m.scale + m.y })
/** What a frame does on its way into the run: filling it (cut at the sides) or
 *  standing in it whole. */
function frameMap(width: number, height: number, toWidth: number, toHeight: number, whole: boolean): Map2 {
  const scale = (whole ? Math.min : Math.max)(toWidth / width, toHeight / height)
  return { scale, x: (toWidth - width * scale) / 2, y: (toHeight - height * scale) / 2 }
}

/** Does the run keep the head, as far as the source shows it? */
function headStays(body: Body, m: Map2, width: number, height: number, sourceWidth: number): boolean {
  const head = headOf(body)
  if (!head) return true
  const top = through(m, { x: Math.max(0, head.at.x - head.reach), y: Math.max(0, head.at.y - head.reach) })
  const right = Math.min(sourceWidth, head.at.x + head.reach) * m.scale + m.x
  const slack = height * 0.02
  return top.y >= -slack && top.x >= -slack && right <= width + slack
}

export type MotionFit =
  | { status: 'no-figure' | 'no-person' | 'same' }
  | {
    status: 'fit'
    /** Where the whole character picture goes in the frame of the run, in its
     *  pixels. It may reach over the edges and may leave some of it empty. */
    place: Rect
    change: 'smaller' | 'larger' | 'moved'
    /** The skeleton stands in the frame whole: filling it would cut the head. */
    wholeSkeleton: boolean
  }

export function planMotionFit(picture: PoseFrame | undefined, video: PoseFrame[], width: number, height: number): MotionFit {
  const figure = picture && picture.width > 0 && picture.height > 0 ? largest(picture.people) : null
  if (!picture || !figure) return { status: 'no-figure' }
  const usable = video.filter((f) => f.width > 0 && f.height > 0)
  const people = followPerson(usable)
  const start = people.findIndex(Boolean)
  if (start < 0) return { status: 'no-person' }
  const { width: vw, height: vh } = usable[start]

  const filled = frameMap(vw, vh, width, height, false)
  const wholeSkeleton = people.some((b) => b && !headStays(b, filled, width, height, vw))
  const m = wholeSkeleton ? frameMap(vw, vh, width, height, true) : filled
  const moved = (b: Body): Body => b.map((p) => p && through(m, p))

  const opening = people.slice(start, start + OPENING_FRAMES).filter((b): b is Body => !!b).map(moved)
  const ratio = sizeRatio(figure, opening)
  // Too little of either body to compare: the side that shows less is named.
  if (ratio === null) return { status: seen(figure, HIPS).length || seen(figure, SHOULDERS).length === 2 ? 'no-person' : 'no-figure' }
  const scale = Math.min(MAX_ENLARGE, ratio)

  // Trunk and legs of the first frame against the same points of the figure.
  const anchors = (b: Body) => [face(b), b[NECK] ?? null, mean(seen(b, HIPS)), mean(seen(b, KNEES)), mean(seen(b, ANKLES))]
  const mine = anchors(figure), target = anchors(opening[0])
  const both = mine.flatMap((p, i) => { const q = target[i]; return p && q ? [{ p, q }] : [] })
  const from = mean(both.map((b) => b.p)), to = mean(both.map((b) => b.q))
  if (!from || !to) return { status: 'no-person' }
  let x = to.x - from.x * scale
  let y = to.y - from.y * scale

  // The head of the figure stays in the frame, whatever the skeleton says.
  const head = headOf(figure)
  if (head) {
    const reach = head.reach * scale
    const top = Math.max(0, head.at.y * scale - reach)
    const left = Math.max(0, head.at.x * scale - reach)
    const right = Math.min(picture.width * scale, head.at.x * scale + reach)
    y = Math.max(y, -top)
    if (right - left <= width) x = Math.min(Math.max(x, -left), width - right)
  }

  // What the run does without a fit: the picture fills the frame, cut in the middle.
  const plain = frameMap(picture.width, picture.height, width, height, false)
  const change = scale / plain.scale
  const now = through(plain, from), then = through({ scale, x, y }, from)
  if (!wholeSkeleton && Math.abs(change - 1) <= SAME_SIZE && dist(now, then) <= height * SAME_PLACE
    && headStays(figure, plain, width, height, picture.width)) return { status: 'same' }
  return {
    status: 'fit',
    place: {
      x: Math.round(x), y: Math.round(y),
      width: Math.max(1, Math.round(picture.width * scale)), height: Math.max(1, Math.round(picture.height * scale)),
    },
    change: change < 1 - SAME_SIZE ? 'smaller' : change > 1 + SAME_SIZE ? 'larger' : 'moved',
    wholeSkeleton,
  }
}

/** The line under the result and on the way there. Nothing to say, no line. */
export function motionFitLine(fit: MotionFit): string | null {
  switch (fit.status) {
    case 'same': return null
    case 'no-figure': return 'LU found no body in your character picture, so its size was not matched to the video.'
    case 'no-person': return 'LU found no person in the video, so the size of your character was not matched.'
    case 'fit': return fit.change === 'moved'
      ? 'Your character was moved to where the person in the video stands.'
      : `Your character was made ${fit.change} to match the person in the video.`
  }
}

/**
 * Fills the frame around the placed picture, in place. `data` is RGBA, `rect`
 * where the picture lies. The sides carry on the colours of the picture's edge
 * row by row, softer the further out, so a tree at the edge does not become a
 * bar. Above and below it runs from corner to corner instead, or the legs of a
 * figure that ends at the edge would be drawn out.
 */
export function fillAround(data: Uint8ClampedArray, width: number, height: number, rect: Rect): void {
  const x0 = Math.max(0, rect.x), y0 = Math.max(0, rect.y)
  const x1 = Math.min(width, rect.x + rect.width), y1 = Math.min(height, rect.y + rect.height)
  if (x1 <= x0 || y1 <= y0) return
  const rows = y1 - y0
  const deep = Math.max(1, Math.min(8, Math.round((x1 - x0) * 0.02)))

  /** The colour of an edge around a row, `reach` rows up and down. Rows past
   *  the ends of the picture count as its first and last one. */
  const edge = (fromX: number) => {
    const sums = [0, 1, 2].map(() => new Float64Array(rows + 1))
    for (let y = 0; y < rows; y++) {
      for (let c = 0; c < 3; c++) {
        let v = 0
        for (let x = fromX; x < fromX + deep; x++) v += data[((y + y0) * width + x) * 4 + c]
        sums[c][y + 1] = sums[c][y] + v / deep
      }
    }
    const total = (c: number, end: number) => {
      const s = sums[c]
      if (end <= 0) return end * s[1]
      return end <= rows ? s[end] : s[rows] + (end - rows) * (s[rows] - s[rows - 1])
    }
    return (row: number, reach: number, c: number) => (total(c, row + reach + 1) - total(c, row - reach)) / (2 * reach + 1)
  }
  const left = edge(x0), right = edge(x1 - deep)
  for (let y = 0; y < height; y++) {
    const inside = y >= y0 && y < y1
    const row = y - y0
    for (let x = 0; x < width; x++) {
      if (inside && x >= x0 && x < x1) continue
      const i = (y * width + x) * 4
      const t = (x - x0) / Math.max(1, x1 - 1 - x0)
      for (let c = 0; c < 3; c++) {
        data[i + c] = t <= 0 ? left(row, Math.round((x0 - x) / 3), c)
          : t >= 1 ? right(row, Math.round((x - x1 + 1) / 3), c)
          : left(row, 0, c) * (1 - t) + right(row, 0, c) * t
      }
      data[i + 3] = 255
    }
  }
}
