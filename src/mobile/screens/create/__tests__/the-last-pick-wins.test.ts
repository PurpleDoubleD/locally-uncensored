// @vitest-environment jsdom
/**
 * The phone side of lib/create/late-input: a photo is decoded, a result is
 * fetched, a video is read, and the user goes on meanwhile. The last pick
 * stands. The desktop side: components/create/experimental/__tests__/the-last-pick-wins.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const io = vi.hoisted(() => ({ waiting: new Map<string, () => void>(), videos: [] as Array<() => void>, uploads: [] as Array<() => void> }))
vi.mock('../parts/photos', async (orig) => {
  const read = (name: string) => new Promise((resolve) => { io.waiting.set(name, () => resolve({ filename: '', name, url: `data:image/png;base64,${btoa(name)}`, width: 8, height: 8 })) })
  return { ...(await orig<object>()), loadPhoneImage: vi.fn((f: File) => read(f.name)), loadPhoneImageFromBlob: vi.fn((_b: Blob, name: string) => (name.includes('-frame-') ? Promise.resolve({ filename: '', name, url: `data:${name}`, width: 8, height: 8 }) : read(name))) }
})
vi.mock('../parts/adapters/result-url', async (orig) => ({ ...(await orig<object>()), fetchItemBlob: vi.fn(async () => new Blob(['x'])) }))
vi.mock('../../../../lib/video-frames', async (orig) => ({
  ...(await orig<object>()),
  framesAcrossVideo: vi.fn(() => new Promise((resolve) => { io.videos.push(() => resolve([new Blob(['f'])])) })),
}))
vi.mock('../../../../api/cloud/jobs', async (orig) => ({
  ...(await orig<object>()),
  uploadInput: vi.fn(() => new Promise((resolve) => { const n = io.uploads.length + 1; io.uploads.push(() => resolve(`inputs/${n}`)) })),
}))

import { addSourceFiles, takeItemAsSource } from '../parts/actions'
import { removeBatchEntry } from '../parts/batch-runner'
import { clearVideo, readVideoFrames, useThreeDVideo } from '../parts/three-d'
import { __resetGuidedForTests, attachGuidedFiles, openGuided, startOverGuided, useGuided } from '../parts/guided-run'
import { CREATE_PRESETS } from '../../../../lib/render/create-presets'
import { useCreateStore, type GalleryItem, type ImageRef } from '../../../../stores/createStore'

const store = () => useCreateStore.getState()
const url = (name: string) => `data:image/png;base64,${btoa(name)}`
const png = (name: string) => new File([name], name, { type: 'image/png' })
const own: ImageRef = { filename: '', url: 'data:own', width: 8, height: 8 }
const land = async (name: string) => {
  await vi.waitFor(() => { if (!io.waiting.has(name)) throw new Error(`${name} is not being read`) })
  io.waiting.get(name)!(); io.waiting.delete(name)
}

beforeEach(() => {
  io.waiting.clear(); io.videos.length = 0; io.uploads.length = 0
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:x')
  globalThis.URL.revokeObjectURL = vi.fn()
  useCreateStore.setState({ batchSources: [], batchRun: null, gallery: [], inputsKept: null, threeDWay: 'image' } as never)
  store().setIntent('edit')
  store().setSource(null)
  useThreeDVideo.setState({ name: null, frames: [], picked: [], reading: false })
  __resetGuidedForTests()
})

describe('the photo of Create on the phone', () => {
  it('two photos in a row: the second one stands', async () => {
    const old = addSourceFiles([png('old.png')])
    const fresh = addSourceFiles([png('new.png')])
    await land('new.png'); await land('old.png')
    expect((await old).ok).toBe(true)
    await fresh
    expect(store().source?.url).toBe(url('new.png'))
  })

  it('the tool changed while the photo is read: the photo comes along, the tool stays', async () => {
    const added = addSourceFiles([png('a.png')])
    store().setIntent('animate')
    await land('a.png')
    await added
    expect(store().intent()).toBe('animate')
    expect(store().source?.url).toBe(url('a.png'))
  })

  it('a result of the gallery fetched too late neither changes the tool nor the photo', async () => {
    const taken = takeItemAsSource({ id: 'g1', type: 'image' } as GalleryItem, 'upscale')
    store().setSource(own)
    await land('g1.png')
    expect(await taken).toBe(false)
    expect(store().intent()).toBe('edit')
    expect(store().source).toBe(own)
  })

  it('two entries taken off the batch in a row: the first of the rest is shown', async () => {
    const entry = (n: string) => ({ blob: png(n), name: n, url: `blob:${n}` })
    useCreateStore.setState({ source: own, batchSources: ['a', 'b', 'c', 'd'].map(entry) } as never)
    const one = removeBatchEntry(0)
    const two = removeBatchEntry(0)
    await land('c'); await land('b')
    await Promise.all([one, two])
    expect(store().source?.url).toBe(url('c'))
  })
})

describe('3D from a video', () => {
  const video = (n: string) => new File(['x'], n, { type: 'video/mp4' })
  it('two videos in a row: the frames are of the second one', async () => {
    const old = readVideoFrames(video('old.mp4'), 1)
    const fresh = readVideoFrames(video('new.mp4'), 1)
    io.videos[1](); await fresh
    io.videos[0](); await old
    expect(useThreeDVideo.getState().name).toBe('new.mp4')
    expect(store().source?.url).toBe('data:new-frame-1.jpg')
  })

  it('left for Edit while it is read: the photo there stays', async () => {
    const read = readVideoFrames(video('a.mp4'), 1)
    store().setIntent('edit')
    store().setSource(own)
    io.videos[0](); await read
    expect(store().source).toBe(own)
  })

  it('removed while it is read: it does not come back', async () => {
    const read = readVideoFrames(video('a.mp4'), 1)
    clearVideo()
    io.videos[0](); await read
    expect(useThreeDVideo.getState().frames).toEqual([])
    expect(store().source).toBeNull()
  })
})

describe('a guided preset', () => {
  it('Start over while a file goes up: the new start is empty and can take a file', async () => {
    const preset = CREATE_PRESETS.find((p) => p.id === 'your-character')!
    openGuided(preset)
    const old = attachGuidedFiles('source_path', [png('old.png')])
    await land('old.png')
    await vi.waitFor(() => expect(io.uploads).toHaveLength(1))
    startOverGuided()
    expect(useGuided.getState().uploading).toBeNull()
    io.uploads[0]()
    expect(await old).toBe(false)
    expect(useGuided.getState().paths).toEqual({})
  })
})
