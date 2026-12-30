/**
 * The gallery shows the seed a cloud run was really made with, and the server
 * got that very seed. The server is a stand-in: nothing is booked.
 *
 * Before, a Studio run was filed with a number that was rolled here and never
 * sent, also when the customer had set a seed of their own, and a lane whose
 * run takes no seed was filed with one as well.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Payload = { kind: string; model: string; prompt: string; params: Record<string, unknown> & { studio_options?: Record<string, unknown>; count?: number } }
vi.mock('react', async (orig) => ({ ...((await orig()) as Record<string, unknown>), useCallback: (fn: unknown) => fn }))
const h = vi.hoisted(() => ({ sent: [] as Payload[] }))
vi.mock('../useContentPolicy', () => ({ contentPolicySnapshot: () => 'off' as const, loadContentPolicy: async () => 'off' as const }))
vi.mock('../../api/cloud/jobs', () => ({
  uploadInput: vi.fn(async (_b: Blob, role: string) => `user-1/${role}`),
  getJob: vi.fn(async () => ({ id: 'q', result_url: 'https://storage.example/q.mp4' })),
  adoptInput: vi.fn(async () => 'user-1/adopted'),
  cancelJob: vi.fn(async () => ({ status: 'canceled' })),
  submitCloudJob: vi.fn(async (p: Payload) => {
    h.sent.push(p)
    const ids = Array.from({ length: p.params.count ?? 1 }, (_, i) => `job-${i}`)
    return ids.length === 1 ? { id: ids[0] } : { id: ids[0], jobs: ids.map((id) => ({ id })), requested: ids.length }
  }),
  pollJob: vi.fn(async (id: string) => ({ id, kind: 'image', model: h.sent.at(-1)!.model, status: 'succeeded', result_url: `https://storage.example/${id}.png`, attestation: null })),
  CloudJobError: class extends Error { status = 0 },
  QuoteChangedError: class extends Error {},
}))
vi.mock('../../api/cloud/studio', () => ({ studioQuote: vi.fn(async () => ({ credits: 42 })), StudioQuoteChangedError: class extends Error {} }))

import { useCloudCreate } from '../useCloudCreate'
import { useCreateStore } from '../../stores/createStore'
import { useCloudCatalogStore } from '../../stores/cloudCatalogStore'
import { neuerServer } from '../../lib/render/__tests__/fixtures/test-catalogs'
import { resultFacts } from '../../lib/render/result-facts'

const st = () => useCreateStore.getState()
const seeds = () => Object.fromEntries(st().gallery.map((g) => [g.jobId, g.seed]))
const lines = () => st().gallery.flatMap((g) => resultFacts(g)).filter((f) => f.startsWith('seed'))
const IMAGE = { filename: 'a.png', url: 'data:image/png;base64,AA', width: 512, height: 512 }
const SOUND = { name: 'v.mp3', url: 'blob:v', blob: new Blob(['x']) }

beforeEach(() => {
  h.sent.length = 0
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['x']) })))
  useCreateStore.setState({
    isGenerating: false, error: null, backend: 'cloud', source: null, mask: null, references: [], audioInput: null, videoInput: null,
    voiceFromJob: null, gallery: [], cloudStudioOptions: {}, cloudStudioCredits: null, cloudImageCount: 1, seed: -1,
  })
  useCloudCatalogStore.setState({ models: neuerServer() })
})
async function image(model: string, prompt = 'a quiet harbour') {
  st().setIntent('image')
  st().setCloudImageModel(model)
  st().setPrompt(prompt)
}

describe('a Studio model that takes a seed', () => {
  it('the seed the customer set is sent and shown', async () => {
    await image('nucleus-image')
    st().setCloudStudioOptions({ seed: 42 })
    await useCloudCreate().generate()
    expect(st().error).toBeNull()
    expect(h.sent[0].params.studio_options).toMatchObject({ seed: 42 })
    expect(seeds()).toEqual({ 'job-0': 42 })
  })

  it('without one the seed is rolled here, sent and shown', async () => {
    await image('nucleus-image')
    await useCloudCreate().generate()
    const sent = h.sent[0].params.studio_options!.seed as number
    expect(Number.isInteger(sent) && sent >= 0).toBe(true)
    expect(seeds()).toEqual({ 'job-0': sent })
    expect(st().cloudStudioOptions, 'the next run rolls again').toEqual({})
  })

  it('several images: each shows its own, one up per image as the server counts', async () => {
    await image('nucleus-image')
    st().setCloudImageCount(3)
    st().setCloudStudioOptions({ seed: 100 })
    await useCloudCreate().generate()
    expect(h.sent[0].params.count).toBe(3)
    expect(seeds()).toEqual({ 'job-0': 100, 'job-1': 101, 'job-2': 102 })
  })

  it('Midjourney: a seed typed into the prompt is the seed of the run, not a second one next to it', async () => {
    await image('midjourney', 'a quiet harbour --seed 77')
    await useCloudCreate().generate()
    expect(st().error).toBeNull()
    expect(h.sent[0].params.studio_options).toMatchObject({ seed: 77 })
    expect(seeds()).toEqual({ 'job-0': 77 })
  })
})

describe('a model or lane that takes no seed', () => {
  it('a Studio model without the field gets none and shows none', async () => {
    await image('gpt-image-2')
    await useCloudCreate().generate()
    expect(st().error).toBeNull()
    expect(h.sent[0].params.studio_options).not.toHaveProperty('seed')
    expect(lines()).toEqual([])
  })

  it('classic lip sync sends none and shows none, whatever the image tab holds', async () => {
    st().setIntent('lipsync')
    st().setCloudOpModel('infinitetalk-fast')
    useCreateStore.setState({ source: IMAGE, audioInput: SOUND, seed: 5 })
    await useCloudCreate().generate()
    expect(st().error).toBeNull()
    expect(h.sent[0].params).not.toHaveProperty('seed')
    expect(lines()).toEqual([])
  })
})

describe('classic models', () => {
  it('an image keeps the seed that was sent', async () => {
    await image('flux-schnell')
    useCreateStore.setState({ seed: 9 })
    await useCloudCreate().generate()
    expect(h.sent[0].params.seed).toBe(9)
    expect(seeds()).toEqual({ 'job-0': 9 })
  })

  it.each([['ace-step-1.5', 9], ['sonilo-music', 0]] as const)('music on %s: seed %s (0: it takes none)', async (model, seed) => {
    useCreateStore.setState({ seed: 9 })
    st().setIntent('music')
    st().setCloudOpModel(model)
    st().setPrompt('calm piano')
    await useCloudCreate().generate()
    expect(st().error).toBeNull()
    expect(h.sent[0].model).toBe(model)
    expect(h.sent[0].params.seed).toBe(seed || undefined)
    expect(seeds()).toEqual({ 'job-0': seed })
  })
})
