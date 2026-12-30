/** The line under the approval says what will really be made (4.0.0, chat to Create). */
import { beforeEach, describe, expect, it } from 'vitest'
import { mediaPlanLine } from '../media-plan-line'
import { useCreateStore } from '../../stores/createStore'

beforeEach(() => {
  const s = useCreateStore.getState()
  useCreateStore.setState({ backend: 'local', loraLanes: {}, loraStrengths: {}, imageModelList: [{ name: 'v1-5.safetensors', type: 'sd15', source: 'checkpoint' }] } as never)
  s.setIntent('image')
  s.setImageModel('sub/Juggernaut-XL_v9.safetensors', 'sdxl')
  s.setSize(1440, 2560)
  useCreateStore.setState({ selectedLoras: [] })
})

describe('mediaPlanLine', () => {
  it('model and size of Create, LoRAs of the call with their strengths', () => {
    expect(mediaPlanLine('image_generate', { prompt: 'x', lora: ['a.safetensors', 'b'], loraStrength: [0.7, 0.4], steps: 30 }))
      .toBe('Juggernaut-XL_v9 · 1440 × 2560 · 30 steps · LoRA a 0.7 · LoRA b 0.4')
  })
  it('the LoRAs ticked in Create where the call names none', () => {
    useCreateStore.setState({ selectedLoras: [{ name: 'ink.safetensors', strength: 0.6 }] })
    expect(mediaPlanLine('image_generate', { prompt: 'x' })).toBe('Juggernaut-XL_v9 · 1440 × 2560 · LoRA ink 0.6')
  })
  it('another model: the shape at its own pixel count, no LoRA of Create', () => {
    useCreateStore.setState({ selectedLoras: [{ name: 'ink.safetensors', strength: 0.6 }] })
    expect(mediaPlanLine('image_generate', { prompt: 'x', model: 'v1-5' })).toBe('v1-5 · 384 × 688')
  })
  it('what a small model made up is not on the line, as it is not in the run', () => {
    const text = 'a cat'
    expect(mediaPlanLine('image_generate', { prompt: 'x', model: 'v1', steps: 5, character: 'none' }, { text, all: text, single: true })).toBe('Juggernaut-XL_v9 · 1440 × 2560')
  })
  it('no model yet, an edit, a clip, and nothing for other tools', () => {
    useCreateStore.setState({ imageModel: '' })
    expect(mediaPlanLine('image_generate', { prompt: 'x' })).toBe('no model picked in Create')
    expect(mediaPlanLine('image_generate', { prompt: 'x', model: 'v1-5', inputImage: 'attachment 1' })).toBe('v1-5 · changes a picture')
    useCreateStore.setState({ videoModel: 'wan2.2_ti2v_5B.safetensors' })
    expect(mediaPlanLine('video_generate', { prompt: 'x', seconds: 4 })).toBe('wan2.2_ti2v_5B · 4 s')
    expect(mediaPlanLine('file_read', { path: 'x' })).toBeNull()
  })
})
