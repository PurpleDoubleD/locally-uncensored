/**
 * W75 (Discord help-18, 24.11.2026): Wan 2.2 I2V only showed up under
 * Animate, and the Video tab offered a download as if no video model were
 * installed. The setup card now names the model and opens Animate.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/video-model-under-animate-w75.test.ts
 */
import { describe, expect, it } from 'vitest'
import { animateOnlyLine, animateOnlyVideoModels, laneModelCount } from '../stageGate'
import { classifyModel } from '../../../../api/comfyui'

const listed = (...names: string[]) => names.map((name) => ({ name, type: classifyModel(name), source: 'diffusion_model' as const }))
const I2V_HIGH = 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors'
const I2V_LOW = 'wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors'
const T2V = 'wan2.1_t2v_1.3B_fp16.safetensors'

describe('W75: a video model that runs under Animate only', () => {
  it('the reported box: the Video tab counts nothing, Animate counts the model', () => {
    const list = listed(I2V_HIGH, I2V_LOW)
    expect(laneModelCount('video', 'video', { image: [], video: list, audio: [], lipsync: [], motion: [] })).toBe(0)
    expect(laneModelCount('animate', 'video', { image: [], video: list, audio: [], lipsync: [], motion: [] })).toBeGreaterThan(0)
  })

  it('the card names it and where it is', () => {
    const only = animateOnlyVideoModels(listed(I2V_HIGH))
    expect(only.map((m) => m.name)).toEqual([I2V_HIGH])
    expect(animateOnlyLine(only)).toBe('wan2.2_i2v_high_noise_14B_fp8_scaled makes a video from a picture, so it is under Animate.')
  })

  it('several such models are counted, not listed', () => {
    const only = animateOnlyVideoModels(listed(I2V_HIGH, I2V_LOW))
    expect(animateOnlyLine(only)).toMatch(/^\d+ of your video models make a video from a picture, so they are under Animate\.$/)
  })

  it('COUNTER-CHECK: a text to video model is not named, and with none installed there is no line', () => {
    expect(animateOnlyVideoModels(listed(T2V))).toEqual([])
    expect(animateOnlyLine(animateOnlyVideoModels([]))).toBeNull()
  })
})
