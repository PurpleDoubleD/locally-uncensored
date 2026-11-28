/**
 * W74 (Discord feature-requests, 27.11.2026): the further pictures of Animate
 * (Picture 2, 3 …) should reach a workflow of the user's own. Before, only the
 * first LoadImage got the picture on the Stage; the others kept whatever file
 * the workflow named, and Animate offered no further pictures at all.
 *
 * Run: npx vitest run src/api/__tests__/own-workflow-takes-animate-pictures-w74.test.ts
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../backend', async (orig) => ({ ...(await orig<typeof import('../backend')>()), localFetch: vi.fn(async () => new Response('{}')) }))

import { injectParameters, autoDetectParameterMap } from '../workflows'
import { ownWorkflowPictureNodes, ownWorkflowPictureSlots } from '../../lib/own-workflow-pictures'
import type { ComfyApiGraph } from '../../types/comfy-graph'

// Three loaders, numbered out of order in the file: 3 is the Stage picture.
const GRAPH: ComfyApiGraph = {
  '3': { class_type: 'LoadImage', inputs: { image: 'start.png' }, _meta: { title: 'Start' } },
  '12': { class_type: 'LoadImage', inputs: { image: 'third.png' } },
  '9': { class_type: 'LoadImage', inputs: { image: 'second.png' } },
  '5': { class_type: 'CLIPTextEncode', inputs: { text: 'a dancer', clip: ['1', 1] } },
  '20': { class_type: 'VHS_VideoCombine', inputs: { images: ['8', 0], frame_rate: 16 } },
}
const animate = (extra: Record<string, unknown> = {}) => ({
  model: 'my_wan.safetensors', prompt: 'she dances', negativePrompt: '', sampler: 'euler', scheduler: 'simple',
  steps: 6, cfgScale: 1, width: 832, height: 480, seed: 1, batchSize: 1, frames: 81, fps: 16,
  inputImage: 'stage.png', ...extra,
}) as never

describe('W74: Animate pictures in an own workflow', () => {
  it('the loaders after the Stage one are Picture 2, 3 … in node order', () => {
    expect(ownWorkflowPictureNodes(GRAPH)).toEqual(['9', '12'])
    expect(ownWorkflowPictureSlots(GRAPH)).toBe(2)
    expect(ownWorkflowPictureSlots({ '1': { class_type: 'LoadImage', inputs: { image: 'a.png' } } })).toBe(0)
  })

  it('the Stage picture goes to the first loader, Picture 2 and 3 to the others (red before the fix)', async () => {
    const wf = await injectParameters(GRAPH, autoDetectParameterMap(GRAPH), animate({ referenceImages: ['p2.png', 'p3.png'] }), 'wan')
    expect(wf['3'].inputs?.image).toBe('stage.png')
    expect(wf['9'].inputs?.image).toBe('p2.png')
    expect(wf['12'].inputs?.image).toBe('p3.png')
  })

  it('a picture given in Animate wins over a file picked under Workflow parameters, a loader without one keeps that file', async () => {
    const wf = await injectParameters(GRAPH, autoDetectParameterMap(GRAPH), animate({ referenceImages: ['p2.png'] }), 'wan',
      { '9': { image: 'browsed_a.png' }, '12': { image: 'browsed_b.png' } })
    expect(wf['9'].inputs?.image).toBe('p2.png')
    expect(wf['12'].inputs?.image).toBe('browsed_b.png')
  })

  it('COUNTER-CHECK: without further pictures the workflow keeps its own files', async () => {
    const wf = await injectParameters(GRAPH, autoDetectParameterMap(GRAPH), animate(), 'wan')
    expect(wf['9'].inputs?.image).toBe('second.png')
    expect(wf['12'].inputs?.image).toBe('third.png')
  })
})
