/**
 * W122 (Discord feature-requests, 16.12.2026): every finished picture and
 * clip says how long it took to render. The time is kept on the gallery
 * entry, under the result and in its settings.
 *
 * Run: npx vitest run src/lib/render/__tests__/render-time-w122.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderTimeFor, useCreateStore, type GalleryItem } from '../../../stores/createStore'
import { renderTimeText } from '../render-time'
import { resultFacts } from '../result-facts'
import { runSettings } from '../run-settings'

const item = (extra: Partial<GalleryItem> = {}): GalleryItem => ({
  id: `g-${Math.random()}`, type: 'image', filename: 'a.png', subfolder: '', prompt: 'a fox', negativePrompt: '',
  model: 'sd_turbo.safetensors', modelType: 'sd15', seed: 7, steps: 20, cfgScale: 7, sampler: 'euler', scheduler: 'normal',
  width: 512, height: 512, batchSize: 1, createdAt: 1, ...extra,
})

afterEach(() => { vi.useRealTimers() })

describe('the words for a render time', () => {
  it.each([
    [4200, '4.2 s'], [950, '1.0 s'], [38_400, '38 s'], [192_000, '3 min 12 s'], [3_840_000, '1 h 4 min'],
  ])('%i ms is %s', (ms, text) => { expect(renderTimeText(ms)).toBe(text) })

  it('COUNTER-CHECK: no time, no words', () => {
    expect(renderTimeText(undefined)).toBe('')
    expect(renderTimeText(Number.NaN)).toBe('')
    expect(renderTimeText(-5)).toBe('')
  })
})

describe('the result says it', () => {
  it('under the result, right after the size', () => {
    expect(resultFacts(item({ renderMs: 38_000 }))).toEqual(['512×512', '38 s', 'seed 7', 'sd turbo'])
    expect(resultFacts(item({ type: 'video', renderMs: 192_000 }))).toEqual(['512×512', '3 min 12 s', 'seed 7', 'sd turbo'])
  })

  it('in the settings, last', () => {
    const settings = runSettings(item({ renderMs: 4200 }))
    expect(settings[settings.length - 1]).toEqual({ label: 'Render time', value: '4.2 s' })
  })

  it('COUNTER-CHECK: an entry from before keeps its line', () => {
    expect(resultFacts(item())).toEqual(['512×512', 'seed 7', 'sd turbo'])
    expect(runSettings(item()).some((s) => s.label === 'Render time')).toBe(false)
  })
})

describe('the clock', () => {
  it('runs from the start of the render to each result; a Mac batch names each image\'s own time', () => {
    const first = renderTimeFor(item(), { at: 1000 }, 31_000)
    expect(first.item.renderMs).toBe(30_000)
    const second = renderTimeFor(item(), first.mark, 51_000)
    expect(second.item.renderMs).toBe(20_000)
  })

  it('results that come in together (a ComfyUI batch) share the time of the first', () => {
    const first = renderTimeFor(item(), { at: 0 }, 40_000)
    const second = renderTimeFor(item(), first.mark, 40_005)
    expect(second.item.renderMs).toBe(40_000)
  })

  it('COUNTER-CHECK: no render running, or a time already named, is left alone', () => {
    expect(renderTimeFor(item(), null, 5000).item.renderMs).toBeUndefined()
    expect(renderTimeFor(item({ renderMs: 12 }), { at: 0 }, 5000).item.renderMs).toBe(12)
  })

  it('through the store: Create starts it, the gallery entry keeps it', () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    useCreateStore.setState({ gallery: [], isGenerating: false, runMark: null, backend: 'local' } as never)
    const s = useCreateStore.getState()
    s.setIsGenerating(true)
    vi.setSystemTime(142_000)
    // A chain's next step does not restart the clock.
    s.setIsGenerating(true)
    s.addToGallery(item({ id: 'done' }))
    s.setIsGenerating(false)
    expect(useCreateStore.getState().gallery.find((g) => g.id === 'done')?.renderMs).toBe(42_000)
    // A result that comes in later with nothing running (the phone's) has none.
    useCreateStore.getState().addToGallery(item({ id: 'phone' }))
    expect(useCreateStore.getState().gallery.find((g) => g.id === 'phone')?.renderMs).toBeUndefined()
  })
})
