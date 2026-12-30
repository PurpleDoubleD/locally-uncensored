// GitHub #453: where the character picture goes so its figure stands on the
// skeleton of the driving video. Bodies are built from shares of their own
// height, so every expectation is a plain number.
import { describe, it, expect } from 'vitest'
import { fillAround, motionFitLine, parsePose, planMotionFit, type Body, type MotionFit, type Point, type PoseFrame } from '../motion-fit'

/** A standing body, `tall` from nose to ankles, its nose at (cx, top). */
function body(cx: number, top: number, tall: number, over: Record<number, Point | null> = {}): Body {
  const at = (dx: number, dy: number): Point => ({ x: cx + dx * tall, y: top + dy * tall })
  const b: Body = [
    at(0, 0), at(0, 0.14), at(-0.11, 0.14), at(-0.15, 0.3), at(-0.16, 0.45), at(0.11, 0.14), at(0.15, 0.3), at(0.16, 0.45),
    at(-0.07, 0.47), at(-0.07, 0.73), at(-0.07, 1), at(0.07, 0.47), at(0.07, 0.73), at(0.07, 1),
    at(-0.02, -0.02), at(0.02, -0.02), at(-0.05, 0), at(0.05, 0),
  ]
  for (const [i, p] of Object.entries(over)) b[Number(i)] = p
  return b
}
const frame = (width: number, height: number, ...people: Body[]): PoseFrame => ({ width, height, people })
const fitted = (fit: MotionFit) => { if (fit.status !== 'fit') throw new Error(fit.status); return fit }
/** Where a point of the picture lands in the run. */
const lands = (fit: MotionFit, picture: PoseFrame, p: Point) => {
  const { place } = fitted(fit)
  return { x: place.x + (p.x / picture.width) * place.width, y: place.y + (p.y / picture.height) * place.height }
}

describe('the picture goes where the skeleton is', () => {
  // The setup of the report: both 512x768, run 480x832, the figure fills the
  // picture, the dancer covers about a quarter of the height.
  const picture = frame(512, 768, body(256, 70, 660))
  const dancer = body(300, 300, 180)
  const fit = planMotionFit(picture, Array(17).fill(frame(512, 768, dancer)), 480, 832)

  it('shrinks a full frame figure onto a small dancer', () => {
    expect(fitted(fit)).toMatchObject({ change: 'smaller', wholeSkeleton: false })
    // The video fills 480x832: scaled by 832/768, the rest cut left and right.
    const s = 832 / 768, cut = (512 * s - 480) / 2
    picture.people[0].forEach((p, i) => {
      const got = lands(fit, picture, p!), want = { x: dancer[i]!.x * s - cut, y: dancer[i]!.y * s }
      expect(Math.abs(got.x - want.x)).toBeLessThan(1.5)
      expect(Math.abs(got.y - want.y)).toBeLessThan(1.5)
    })
  })

  it('enlarges a small figure, but not past four times its pixels', () => {
    const small = frame(512, 768, body(256, 300, 160))
    expect(fitted(planMotionFit(small, [frame(512, 768, body(256, 80, 600))], 480, 832)).change).toBe('larger')
    const tiny = frame(512, 768, body(256, 300, 40))
    expect(fitted(planMotionFit(tiny, [frame(512, 768, body(256, 80, 600))], 480, 832)).place.width).toBe(512 * 4)
  })

  it('raised arms and a second dancer change nothing', () => {
    const arms = body(300, 300, 180, { 4: { x: 260, y: 200 }, 7: { x: 340, y: 200 } })
    expect(planMotionFit(picture, [frame(512, 768, body(80, 400, 90), arms)], 480, 832)).toEqual(planMotionFit(picture, [frame(512, 768, dancer)], 480, 832))
  })

  it('compares what both show: a bust is not stretched over a whole body', () => {
    const none = Object.fromEntries([8, 9, 10, 11, 12, 13].map((i) => [i, null]))
    const bust = frame(512, 768, body(256, 250, 1200, none))
    const f = fitted(planMotionFit(bust, [frame(480, 832, body(240, 200, 400))], 480, 832))
    expect(f.place.width / 512).toBeCloseTo(400 / 1200, 2)
  })

  it('starts where the clip starts when the dancer walks towards the camera', () => {
    const walk = Array.from({ length: 60 }, (_, i) => frame(480, 832, body(240, 200, i < 16 ? 200 : 200 + i * 6)))
    expect(fitted(planMotionFit(picture, walk, 480, 832)).place.width / 512).toBeCloseTo(200 / 660, 2)
  })

  it('waits for the person when the first frames are empty', () => {
    const late = [frame(512, 768), frame(512, 768), frame(512, 768, dancer)]
    expect(planMotionFit(picture, late, 480, 832)).toEqual(planMotionFit(picture, [frame(512, 768, dancer)], 480, 832))
  })
})

describe('the head stays in the frame', () => {
  it('a portrait figure in a landscape run', () => {
    const picture = frame(512, 768, body(256, 70, 660))
    const f = planMotionFit(picture, [frame(832, 480, body(416, 60, 380))], 832, 480)
    expect(lands(f, picture, { x: 256, y: 0 }).y).toBeGreaterThanOrEqual(-1)
  })

  it('a dancer cut at the head does not push the head of the figure out', () => {
    // On the skeleton the nose would sit 20 above the frame.
    const picture = frame(480, 832, body(240, 200, 600))
    const f = planMotionFit(picture, [frame(480, 832, body(240, -20, 600))], 480, 832)
    const reach = 0.14 * 600 * 0.9
    expect(lands(f, picture, { x: 240, y: 200 - reach }).y).toBeCloseTo(0, 0)
  })

  it('an upright clip in a landscape run keeps the whole skeleton', () => {
    const picture = frame(512, 768, body(256, 70, 660))
    const f = fitted(planMotionFit(picture, [frame(480, 832, body(240, 90, 660))], 832, 480))
    expect(f.wholeSkeleton).toBe(true)
    const s = 480 / 832
    const nose = lands(f, picture, { x: 256, y: 70 })
    expect(Math.abs(nose.y - 90 * s)).toBeLessThan(2)
    expect(Math.abs(nose.x - 416)).toBeLessThan(2)
  })
})

describe('left as it is', () => {
  it('a picture that fits already', () => {
    const same = body(240, 100, 600)
    expect(planMotionFit(frame(480, 832, same), [frame(480, 832, same)], 480, 832)).toEqual({ status: 'same' })
    expect(motionFitLine({ status: 'same' })).toBeNull()
  })

  it('no body in the picture, no person in the video: each says so', () => {
    const one = frame(480, 832, body(240, 100, 600))
    const noFigure = planMotionFit(frame(480, 832), [one], 480, 832)
    const noPerson = planMotionFit(one, [frame(480, 832)], 480, 832)
    expect([noFigure.status, noPerson.status]).toEqual(['no-figure', 'no-person'])
    expect(motionFitLine(noFigure)).toMatch(/character picture/)
    expect(motionFitLine(noPerson)).toMatch(/no person in the video/)
    expect(planMotionFit(undefined, [], 480, 832).status).toBe('no-figure')
  })
})

describe('what DWPreprocessor writes', () => {
  const flat = (b: Body, w = 1, h = 1) => b.flatMap((p) => (p ? [p.x / w, p.y / h, 1] : [0, 0, 0]))
  const one = body(240, 100, 600, { 4: null })

  it('pixels, and the shares of older versions, read the same', () => {
    const json = (kp: number[]) => JSON.stringify([{ people: [{ pose_keypoints_2d: kp, face_keypoints_2d: null }], canvas_width: 480, canvas_height: 832 }])
    const [px] = parsePose(json(flat(one))), [share] = parsePose(json(flat(one, 480, 832)))
    expect(px.people[0][4]).toBeNull()
    px.people[0].forEach((p, i) => p && expect(share.people[0][i]!.x).toBeCloseTo(p.x, 6))
  })

  it('anything else is no pose', () => {
    expect(parsePose('nope')).toEqual([])
    expect(parsePose(undefined)).toEqual([])
    expect(parsePose('[{"people":[{"pose_keypoints_2d":null}],"canvas_width":8,"canvas_height":8}]')).toEqual([{ width: 8, height: 8, people: [] }])
  })
})

describe('the frame around the picture', () => {
  it('carries the edge on at the sides and never draws the feet out', () => {
    const w = 60, h = 60, rect = { x: 20, y: 10, width: 20, height: 30 }
    const data = new Uint8ClampedArray(w * h * 4)
    const put = (x: number, y: number, c: number[]) => c.forEach((v, i) => { data[(y * w + x) * 4 + i] = v })
    const get = (x: number, y: number) => [...data.slice((y * w + x) * 4, (y * w + x) * 4 + 4)]
    // Grey background, a red figure in the middle down to the lower edge.
    for (let y = 10; y < 40; y++) for (let x = 20; x < 40; x++) put(x, y, x >= 27 && x < 33 ? [255, 0, 0, 255] : [100, 100, 100, 255])
    fillAround(data, w, h, rect)
    for (const [x, y] of [[0, 0], [5, 25], [55, 25], [30, 45], [30, 59], [30, 3], [59, 59]]) expect(get(x, y)).toEqual([100, 100, 100, 255])
    expect(get(30, 25)).toEqual([255, 0, 0, 255])
  })

  it('a picture that covers the frame is not touched', () => {
    const data = new Uint8ClampedArray(4 * 4 * 4).fill(7)
    fillAround(data, 4, 4, { x: -3, y: -3, width: 20, height: 20 })
    expect([...data].every((v) => v === 7)).toBe(true)
  })
})
