import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ sent: [] as { params: Record<string, unknown> & { studio_options?: Record<string, unknown> } }[], n: 0 }))
vi.mock('../../../api/cloud/jobs', async (orig) => ({
  ...(await orig<typeof import('../../../api/cloud/jobs')>()),
  submitCloudJob: vi.fn(async (s: (typeof h.sent)[number]) => { h.sent.push(s); return { id: `job-${++h.n}` } }),
}))

import type { CloudJobParams } from '../../../api/cloud/jobs'
import { orderSeed, submitCloudJob } from '../../create/bridge/cloud-jobs'
import { galleryItemsOf } from '../../create/chat-gallery'
import type { Order } from '../../create/order'
import { cloudTakesSeed, sentSeed, withRunSeed } from '../cloud-seed'
import { resultFacts } from '../result-facts'

const studio = (studio_options?: Record<string, unknown>, id?: string): CloudJobParams => ({ op: 'studio', studio_options, client_request_id: id })
const seedOf = (p: CloudJobParams) => sentSeed(p)

describe('which run takes a seed', () => {
  it.each([
    ['nucleus-image', 'studio', true], ['trellis-2', 'studio', true], ['gpt-image-2', 'studio', false], ['seedance-2.5', 'studio', false],
    ['flux-schnell', 'generate', true], ['qwen-image-edit', 'edit', true], ['a-model-newer-than-this-app', 'generate', true],
    ['ace-step-1.5', 'music', true], ['sonilo-music', 'music', false], ['infinitetalk-fast', 'lipsync', false], ['steady-dancer', 'motion', false], ['x', 'upscale', false],
  ])('%s, %s: %s', (model, op, takes) => {
    expect(cloudTakesSeed(model, op)).toBe(takes)
    expect('seed' in (withRunSeed(model, '', { op } as CloudJobParams).studio_options ?? withRunSeed(model, '', { op } as CloudJobParams))).toBe(takes)
  })
})

describe('the seed of a run', () => {
  it('a set one stays, 0 included; -1 means random; the options next to it stay', () => {
    expect(withRunSeed('nucleus-image', '', studio({ seed: 0, size: 'x' })).studio_options).toEqual({ seed: 0, size: 'x' })
    const rolled = withRunSeed('nucleus-image', '', studio({ seed: -1, size: 'x' })).studio_options!
    expect(rolled.size).toBe('x')
    expect(rolled.seed as number).toBeGreaterThanOrEqual(0)
  })

  it('a second try of the same booking names the same seed, another booking another one', () => {
    const a = seedOf(withRunSeed('nucleus-image', '', studio({}, '0f8fad5b-d9cb-469f-a165-70867728950e')))
    expect(seedOf(withRunSeed('nucleus-image', '', studio({}, '0f8fad5b-d9cb-469f-a165-70867728950e')))).toBe(a)
    expect(seedOf(withRunSeed('nucleus-image', '', studio({}, '7c9e6679-7425-40de-944b-e07fc1f90ae7')))).not.toBe(a)
    expect(a).toBeLessThan(2_147_483_647)
  })

  it('Midjourney: the seed in the prompt, only there, and never over one that is set', () => {
    expect(seedOf(withRunSeed('midjourney', 'a cat --seed 77 --v 7', studio()))).toBe(77)
    expect(seedOf(withRunSeed('midjourney', 'a cat \u2014seed 77', studio()))).toBe(77)
    expect(seedOf(withRunSeed('midjourney', 'a cat --seed 77', studio({ seed: 5 })))).toBe(5)
    expect(seedOf(withRunSeed('nucleus-image', 'a cat --seed 77', studio({}, '0f8fad5b-d9cb-469f-a165-000000000005')))).toBe(5)
  })
})

describe('Create in chat', () => {
  beforeEach(() => { h.sent.length = 0 })
  const shelf = (jobId: string) => galleryItemsOf([{
    id: 'o', createdAt: 1, items: [{ title: 'Picture', runs: [{ status: 'done', jobId, resultUrl: 'https://x/a.png', kind: 'image', model: 'nucleus-image', prompt: 'p', options: {} }] }],
  } as unknown as Order])[0]

  it('sends a seed and puts that one on the shelf', async () => {
    const { id } = await submitCloudJob({ kind: 'image', model: 'nucleus-image', prompt: 'p', params: studio({}, '0f8fad5b-d9cb-469f-a165-70867728950e') })
    const sent = h.sent[0].params.studio_options!.seed as number
    expect(sent).toBeGreaterThan(0)
    expect(orderSeed(id)).toBe(sent)
    expect(shelf(id).seed).toBe(sent)
    expect(resultFacts(shelf(id)).some((f) => f === `seed ${sent}`)).toBe(true)
  })

  it('a model without one, and a job this app did not send, show none', async () => {
    const { id } = await submitCloudJob({ kind: 'image', model: 'gpt-image-2', prompt: 'p', params: studio({}, '0f8fad5b-d9cb-469f-a165-70867728950e') })
    expect(h.sent[0].params.studio_options).toEqual({})
    for (const job of [id, 'job-of-yesterday']) expect(resultFacts(shelf(job)).some((f) => f.startsWith('seed'))).toBe(false)
  })
})
