/**
 * W120 (Discord feature-requests, 15.12.2026): eight reference pictures in
 * a set order were gone after one click on another tab. A tab that reads no
 * picture cleared the source, the references and the end picture. Now they
 * are put aside and come back, in the same order, on a tab that reads them.
 *
 * Run: npx vitest run src/stores/__tests__/inputs-kept-w120.test.ts
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { useCreateStore } from '../createStore'
import type { ImageRef } from '../../lib/image-ref'

const pic = (name: string): ImageRef => ({ filename: `${name}.png`, url: `blob:${name}`, width: 64, height: 64 })
const eight = Array.from({ length: 8 }, (_, i) => pic(`ref${i + 1}`))
const st = () => useCreateStore.getState()
const names = () => st().references.map((r) => r.filename)

beforeEach(() => {
  useCreateStore.setState({
    backend: 'local', source: null, mask: null, references: [], endImage: null, inputsKept: null, batchSources: [],
    imageModelList: [], videoModelList: [],
  } as never)
  st().setIntent('edit')
  st().setSource(pic('scene'))
  st().setMask(pic('mask'))
  for (const r of eight) st().addReference(r)
})

describe('a tab switch keeps the pictures', () => {
  it('THE REPORT: Edit to Image and back, the eight references in their order', () => {
    st().setIntent('image')
    expect(st().source).toBeNull()
    expect(st().references).toEqual([])
    st().setIntent('edit')
    expect(st().source?.filename).toBe('scene.png')
    expect(st().mask?.filename).toBe('mask.png')
    expect(names()).toEqual(eight.map((r) => r.filename))
    expect(st().inputsKept).toBeNull()
  })

  it('Animate to Video and Music and back, with its end picture', () => {
    st().setIntent('animate')
    st().setEndImage(pic('end'))
    st().setIntent('video')
    st().setIntent('music')
    st().setIntent('animate')
    expect(st().source?.filename).toBe('scene.png')
    expect(st().endImage?.filename).toBe('end.png')
    expect(names()).toEqual(eight.map((r) => r.filename))
  })

  it('3D keeps the source and puts the references aside until Edit', () => {
    st().setIntent('3d')
    expect(st().source?.filename).toBe('scene.png')
    expect(st().references).toEqual([])
    st().setIntent('image')
    st().setIntent('edit')
    expect(st().source?.filename).toBe('scene.png')
    expect(names()).toEqual(eight.map((r) => r.filename))
  })

  it('a new picture on the way back keeps its place; the references still come back', () => {
    st().setIntent('image')
    st().setSource(pic('other'))
    st().setIntent('edit')
    expect(st().source?.filename).toBe('other.png')
    expect(names()).toEqual(eight.map((r) => r.filename))
  })
})

describe('COUNTER-CHECK', () => {
  it('a tab that reads no picture still has none', () => {
    st().setIntent('image')
    st().setIntent('video')
    st().setIntent('music')
    expect(st().source).toBeNull()
    expect(st().references).toEqual([])
  })

  it('taking the picture away takes the references with it, also what was put aside', () => {
    st().setIntent('3d')
    st().setSource(null)
    st().setIntent('edit')
    expect(st().source).toBeNull()
    expect(st().references).toEqual([])
    expect(st().inputsKept).toBeNull()
  })

  it('Edit to Animate is as before: the same pictures stay', () => {
    st().setIntent('animate')
    expect(st().source?.filename).toBe('scene.png')
    expect(names()).toEqual(eight.map((r) => r.filename))
    expect(st().inputsKept).toBeNull()
  })
})
