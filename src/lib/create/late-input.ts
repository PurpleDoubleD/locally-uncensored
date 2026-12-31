/**
 * An input that is read in the background, and a user who goes on meanwhile.
 *
 * A picture is decoded, staged for ComfyUI or fetched from the cloud before it
 * stands in the store. That takes from a blink to several seconds. Written
 * without a look at what happened since, the late answer replaced what the
 * user had picked after it: the older photo won over the newer one, a picture
 * taken away came back, a person of Swap got the face of another, a photo
 * dropped on Edit turned up in 3D. The run then rendered (and charged) the
 * wrong thing.
 *
 * So whoever reads an input claims its place first and asks the claim before
 * writing. The last claim on a place wins, whatever comes in first.
 */
import { useCreateStore, type CreateIntent } from '../../stores/createStore'
import type { ImageRef } from '../image-ref'

/** True while the answer is still wanted. */
export type Claim = () => boolean

const latest = new Map<string, number>()
let counter = 0

/** The bare rule: no later claim on `place`, and `holds()` reads what it read at the claim. */
export function claimPlace(place: string, holds: () => unknown = () => null): Claim {
  const mine = ++counter
  latest.set(place, mine)
  const before = holds()
  return () => latest.get(place) === mine && holds() === before
}

const store = () => useCreateStore.getState()

/** Tabs that read the picture on the Stage and hand it to each other. Extend reads one too, but only the last frame of its own clip. */
const SHARE_SOURCE: ReadonlySet<CreateIntent> = new Set<CreateIntent>(['edit', 'animate', 'upscale', 'eraser', 'removebg', 'motion', 'lipsync', '3d'])

/** The tab as far as its inputs go: 3D from a picture and 3D from a video are two. */
const tabNow = () => (store().intent() === '3d' ? `3d:${store().threeDWay}` : store().intent())

/** The tab is the one of the claim, or one that takes over its picture. */
function sameTab(): Claim {
  const tab = tabNow()
  const shares = (t: string) => t === '3d:image' || (!t.startsWith('3d:') && SHARE_SOURCE.has(t as CreateIntent))
  return () => tabNow() === tab || (shares(tab) && shares(tabNow()))
}

/**
 * The picture on the Stage. Compared by its address, not by the object: the
 * staging for the local backend writes the same picture again with a filename.
 * Claim after a switch of the tab that belongs to the pick, never before it.
 */
export function claimSource(): Claim {
  const mine = claimPlace('source', () => store().source?.url ?? null)
  const here = sameTab()
  return () => mine() && here()
}

/** One more picture beside the source. Several may load at once; they only need the picture they stand beside. */
export function claimBesideSource(): Claim {
  const had = store().source !== null
  const here = sameTab()
  return () => here() && (!had || store().source !== null)
}

export function claimEndImage(): Claim {
  return claimPlace('endImage', () => `${tabNow()}|${store().endImage?.url ?? ''}`)
}

/** What speaks in Talk: an uploaded sound or a voice from the gallery. */
export function claimVoice(): Claim {
  return claimPlace('voice', () => `${store().audioInput?.url ?? ''}|${store().voiceFromJob?.jobId ?? ''}`)
}

/** 3D from words, step one: its picture goes on the Stage as long as the tab stands as it stood at the start. */
export function stillFromWords(): Claim {
  return claimPlace('threeDPicture', () => `${tabNow()}|${store().source?.url ?? ''}`)
}

/**
 * Reads the picture of person `index` of Swap into that person. The person is
 * marked, not counted: another one can be removed or added while it loads. A
 * newer pick for the same person takes the mark over.
 */
export async function fillFigure(index: number, load: () => Promise<ImageRef | null>, character: string | null, wanted: Claim = () => true): Promise<void> {
  const mark = ++counter
  const patch = (change: (f: ReturnType<typeof store>['swapFigures'][number]) => ReturnType<typeof store>['swapFigures'][number], at: (f: { loading?: number }, i: number) => boolean) => {
    const figures = store().swapFigures
    if (figures.some(at)) store().setSwapFigures(figures.map((f, i) => (at(f, i) ? change(f) : f)))
  }
  patch((f) => ({ ...f, loading: mark }), (_, i) => i === index)
  let image: ImageRef | null = null
  try {
    image = await load()
  } finally {
    const got = image && wanted() ? image : null
    patch(({ loading: _done, ...f }) => (got ? { ...f, image: got, character } : f), (f) => f.loading === mark)
  }
}
