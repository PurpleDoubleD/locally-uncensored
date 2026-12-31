// @vitest-environment jsdom
/**
 * The Character area fills Motion, Talk and Swap with the picture of the
 * character on the stage. Found by the red e2e/character-hub.spec.ts
 * (30.12.2026): a photo character on Image loads its photos as the source,
 * leaving Image puts that source aside (W120), and Motion got it back. The
 * stage said Bean, the input was a photo of Oma, and a run would have
 * rendered (and charged) the wrong person.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const gate = vi.hoisted(() => ({ wait: null as Promise<void> | null }))
vi.mock('../loadImage', () => ({
  loadImageRef: vi.fn(async (file: File) => {
    const wait = gate.wait
    if (wait) await wait
    // One and the same address for all: a name must not hang on it.
    return { filename: file.name, url: 'data:image/png;base64,same', width: 8, height: 8 }
  }),
}))

import { imageFromPhotos, openHubAction, openStageAction } from '../hub/hubCharacters'
import { useCreateStore, type ImageRef } from '../../../../stores/createStore'
import type { HubCharacter } from '../../../../lib/create/character-hub'

const photo = () => new Blob(['x'], { type: 'image/jpeg' })
const person = (name: string, photos = 1): HubCharacter =>
  ({ key: `saved:${name}`, kind: 'saved', name, meta: '', image: null, photos: Array.from({ length: photos }, photo) }) as unknown as HubCharacter
const bean = person('Bean')
const oma = person('Oma', 3)
/** A local LoRA: no picture of its own. */
const opa = { key: 'mlx:opa', kind: 'local', name: 'opa', meta: '', image: null } as unknown as HubCharacter
const own: ImageRef = { filename: 'own.png', url: 'blob:own', width: 8, height: 8 }

const store = () => useCreateStore.getState()
const figure = () => store().swapFigures[0]
/** Holds every read back until the returned function is called. */
function hold(): () => void {
  let open = () => {}
  gate.wait = new Promise<void>((r) => { open = r })
  return () => { gate.wait = null; open() }
}

beforeEach(() => {
  gate.wait = null
  useCreateStore.setState({ backend: 'cloud', cloudOp: null, utilityOp: null, removebg: false, hubPhotoImage: null } as never)
  store().setIntent('character')
  store().setSource(null)
  store().setSwapFigures([{ image: null, role: '' }])
})

describe('the character on the stage changes', () => {
  it('Image with the photos of Oma, then Bean: Motion takes Bean', async () => {
    await imageFromPhotos(oma)
    expect(store().source?.character?.name).toBe('Oma')
    store().setIntent('character')
    await openHubAction('swap', bean)
    await openHubAction('motion', bean)
    expect(store().source?.filename).toBe('Bean.jpg')
    expect(store().source?.character?.name).toBe('Bean')
  })

  it('the picture of Oma does not stand there while the one of Bean is read', async () => {
    await imageFromPhotos(oma)
    store().setIntent('character')
    const release = hold()
    const filled = openHubAction('motion', bean)
    expect(store().source).toBeNull()
    release()
    await filled
    expect(store().source?.filename).toBe('Bean.jpg')
  })

  it('Swap takes the new character for person 1', async () => {
    await openHubAction('swap', oma)
    expect(figure().character).toBe('Oma')
    await openHubAction('swap', bean)
    expect(figure().image?.filename).toBe('Bean.jpg')
    expect(figure().character).toBe('Bean')
  })

  it('a character without a picture, or none at all, leaves the input empty', async () => {
    await openHubAction('motion', oma)
    await openHubAction('talk', opa)
    expect(store().source).toBeNull()
    await openHubAction('motion', oma)
    await openHubAction('motion', null, true)
    expect(store().source).toBeNull()
  })
})

describe('what the user put there stays', () => {
  it('an own photo and a character picked in the line survive a change of the action', async () => {
    store().setIntent('motion')
    store().setSource(own)
    await openHubAction('talk', bean)
    expect(store().source).toBe(own)
    const picked = { ...own, character: { key: oma.key, name: 'Oma' } }
    store().setSource(picked)
    await openHubAction('motion', bean)
    expect(store().source).toBe(picked)
  })

  it('a photo uploaded while the picture is read is not overwritten', async () => {
    const release = hold()
    const filled = openHubAction('motion', bean, true)
    store().setSource(own)
    release()
    await filled
    expect(store().source).toBe(own)
  })
})

describe('a picture that is read too late', () => {
  it('Oma, then Bean before the photos of Oma are in: nothing of Oma arrives', async () => {
    const release = hold()
    const late = imageFromPhotos(oma)
    const filled = openHubAction('motion', bean, true)
    release()
    await Promise.all([late, filled])
    expect(store().intent()).toBe('motion')
    expect(store().source?.filename).toBe('Bean.jpg')
    expect(store().references).toEqual([])
  })

  it('left for another tab: the picture does not land there', async () => {
    const release = hold()
    const late = openHubAction('motion', bean)
    store().setIntent('animate')
    release()
    await late
    expect(store().source).toBeNull()
  })

  it('New character opened meanwhile: the page stays open', async () => {
    const release = hold()
    const late = openStageAction('motion', bean, true)
    store().setHubStep('new')
    release()
    await late
    expect(store().hubStep).toBe('new')
  })
})
