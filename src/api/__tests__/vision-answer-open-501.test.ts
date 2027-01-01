/**
 * GitHub #501: nobody said whether the model sees. That is not a no.
 *
 * Run: npx vitest run src/api/__tests__/vision-answer-open-501.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { localFetch } = vi.hoisted(() => ({ localFetch: vi.fn() }))
vi.mock('../backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../backend')>()),
  localFetch: (...a: unknown[]) => localFetch(...a),
}))

import { modelCanSee, modelMayReadPicture, buildVisionFeedback } from '../vision-feedback'
import { modelSupportsVision } from '../ollama'
import { parkPicture, pictureMarker, IMAGE_READ_TOOL } from '../../lib/agent-read-image'
import { isMultimodalUnsupportedError } from '../../lib/ollama-errors'

const show = (capabilities?: string[]) => ({ ok: true, json: async () => (capabilities ? { capabilities } : {}) })
beforeEach(() => localFetch.mockReset())

describe('a picture the user asked about', () => {
  it('goes to a local model whose server says nothing', async () => {
    expect(await modelMayReadPicture('my-finetune', 'openai', undefined, true)).toBe(true)
    const result = `Opened ${pictureMarker(parkPicture({ data: 'QQ==', mimeType: 'image/png', name: 'a.png' }))}`
    const message = await buildVisionFeedback('my-finetune', IMAGE_READ_TOOL, result, 'openai', undefined, true)
    expect(message?.images).toEqual([{ data: 'QQ==', mimeType: 'image/png' }])
    expect(message?.visionFeedback).toBe(true)
  })
  it('does not go out after a clear no, nor to an unknown cloud model', async () => {
    expect(await modelMayReadPicture('gemma-3-4b', 'openai', false, true)).toBe(false)
    expect(await modelMayReadPicture('my-finetune', 'openai', undefined, false)).toBe(false)
  })
  it('pictures LU attaches by itself keep the strict answer', async () => {
    expect(await modelCanSee('my-finetune', 'openai')).toBe(false)
  })
})

describe('Ollama', () => {
  it('its answer counts in both directions', async () => {
    localFetch.mockResolvedValueOnce(show(['completion', 'vision'])).mockResolvedValueOnce(show(['completion']))
    expect(await modelCanSee('wordsmith:31b', 'ollama')).toBe(true)
    expect(await modelCanSee('gemma3:4b-text', 'ollama')).toBe(false)
  })
  it('an older version without the field leaves it to the name', async () => {
    localFetch.mockResolvedValue(show())
    expect(await modelSupportsVision('llava:7b')).toBeUndefined()
    expect(await modelCanSee('llava:7b', 'ollama')).toBe(true)
  })
  it('one failed question is not remembered as blind', async () => {
    localFetch.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(show(['completion', 'vision']))
    expect(await modelCanSee('late:7b', 'ollama')).toBe(false)
    expect(await modelCanSee('late:7b', 'ollama')).toBe(true)
  })
})

it('vLLM\'s two refusals are read as "cannot read pictures"', () => {
  expect(isMultimodalUnsupportedError('my-finetune is not a multimodal model')).toBe(true)
  expect(isMultimodalUnsupportedError('At most 0 image(s) may be provided in one prompt.')).toBe(true)
})
