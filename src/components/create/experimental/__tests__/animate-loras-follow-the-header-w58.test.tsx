// @vitest-environment jsdom
/**
 * W58 add-on (Discord feature-requests and model-recs-18, 23./24.11.2026): in
 * Animate the LoRA stack only showed when the model was "named right", for
 * example with "minimax" in its file name.
 *
 * Cause: the stack asked the file NAME which family the video model is
 * (classifyModel(videoModel)). A CivitAI repack of MiniMax H3 under its own
 * name is placed by its file header (applyHeaderSniff), and the run already
 * used that type, but the stack did not: no LoRA section on a model whose
 * graph applies LoRAs. Now the stack goes by the type of the listed model.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/animate-loras-follow-the-header-w58.test.tsx
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => false }))
vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({
    samplerList: [], schedulerList: [], loraList: ['film_grain.safetensors'], vaeList: [], refreshModelLists: vi.fn(),
  }),
}))

import { ParamGroups } from '../ParamGroups'
import { useCreateStore } from '../../../../stores/createStore'
import { canRunVideoLane, classifyModel, isI2VListed, runnableVideoLaneModels, type ModelType } from '../../../../api/comfyui'

// A CivitAI repack of MiniMax H3 whose name says nothing about the family.
const REPACK = 'h3_nsfw_v2_int8.safetensors'
const SVD = 'svd_xt.safetensors'

function setup(model: string, type: ModelType) {
  useCreateStore.setState({
    backend: 'local', isGenerating: false, cloudOp: null, utilityOp: null, removebg: false,
    expertOpen: false, selectedLoras: [],
    imageModel: '', imageModelList: [],
    videoModel: model, videoModelList: [{ name: model, type }],
  } as never)
  useCreateStore.getState().setIntent('animate')
  render(<ParamGroups />)
  fireEvent.click(screen.getByRole('button', { name: 'Expert' }))
}

afterEach(() => { cleanup() })

describe('W58: Animate offers LoRAs by the model the header found, not by its name', () => {
  it('the name places the repack nowhere', () => {
    expect(classifyModel(REPACK)).toBe('unknown')
  })

  it('a repack the header places as MiniMax H3 shows the LoRA stack (red before the fix)', () => {
    setup(REPACK, 'minimaxh3')
    expect(screen.getByText(/^LoRA stack/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /film_grain/ })).toBeTruthy()
  })

  it('COUNTER-CHECK: a video model whose graph takes no LoRA still shows none', () => {
    setup(SVD, classifyModel(SVD))
    expect(screen.queryByText(/^LoRA stack/)).toBeNull()
  })
})

describe('W58: Animate runs the repack the header placed in MiniMax H3', () => {
  const repack = { name: REPACK, type: 'minimaxh3' as ModelType, source: 'diffusion_model' as const }
  it('it is an Animate model and counts for the lane (red before the fix: the Stage offered a download)', () => {
    expect(canRunVideoLane(repack, 'animate')).toBe(true)
    expect(isI2VListed(repack)).toBe(true)
    expect(runnableVideoLaneModels([repack], 'animate')).toHaveLength(1)
  })
  it('COUNTER-CHECK: the same name without the header stays out, and FastH3 stays text to video', () => {
    expect(canRunVideoLane({ ...repack, type: 'unknown' }, 'animate')).toBe(false)
    const fast = { name: 'fastvideo_fasth3_8step_v2_pruned_bf16.safetensors', type: 'minimaxh3' as ModelType, source: 'diffusion_model' as const }
    expect(canRunVideoLane(fast, 'animate')).toBe(false)
    expect(canRunVideoLane(fast, 'video')).toBe(true)
  })
})
