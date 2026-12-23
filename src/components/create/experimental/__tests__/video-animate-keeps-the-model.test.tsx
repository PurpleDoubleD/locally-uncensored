// @vitest-environment jsdom
/**
 * Video and Animate keep the model (David, 22.12.2026).
 *
 * Seen in the web app: Seedance picked in Video, a picture added, and the run
 * went out on MiniMax, a model he never picked, booked at its price. The
 * Desktop had the same rule underneath: a pick the other tab cannot run fell to
 * the standard model of the tab (modelForOp), unseen in the cloud and locally.
 *
 * Now a pick goes to its twin of the same family (text to video and image to
 * video endpoint of one model). A pick without one is not swapped: the chip
 * shows it greyed, a line says why, and the cloud run waits for another pick.
 * Size, length and aspect go along where the twin takes them.
 *
 * Run: node_modules/.bin/vitest run src/components/create/experimental/__tests__/video-animate-keeps-the-model.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('../../../../hooks/useContentPolicy', () => ({
  useContentPolicy: () => 'soft',
  primeContentPolicyCache: vi.fn(),
}))

import { ModelChip } from '../ModelChip'
import { offLaneVideoLine } from '../laneHint'
import { useCreateStore } from '../../../../stores/createStore'
import {
  animatePickerModels, modelForOp, useCloudCatalogStore, videoPickOffLane, videoPickerModels, videoTwin,
} from '../../../../stores/cloudCatalogStore'
import { neuerServer } from '../../../../lib/render/__tests__/fixtures/test-catalogs'
import { classifyModel, type ClassifiedModel } from '../../../../api/comfyui'
import { laneVideoModel, laneVideoSwapLine } from '../../../../lib/frame-refs'

const local = (...names: string[]): ClassifiedModel[] =>
  names.map((name) => ({ name, type: classifyModel(name), source: 'diffusion_model' }) as ClassifiedModel)

const WAN22_T2V = 'wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors'
const WAN22_I2V = 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors'
const WAN21_T2V = 'wan2.1_t2v_14B_fp8_e4m3fn.safetensors'
const WAN21_I2V = 'wan2.1_i2v_480p_14B_fp8_e4m3fn.safetensors'
const SVD = 'svd_xt.safetensors'
const LTX = 'ltx-video-2b-v0.9.5.safetensors'

const pretty = (n: string) => n.replace(/\.safetensors$/, '')

beforeEach(() => {
  useCloudCatalogStore.setState({ models: neuerServer() })
})

afterEach(() => cleanup())

describe('cloud: the pick of one tab on the other', () => {
  it('every text to video model with an image to video endpoint finds it, and back', () => {
    const pairs = [
      ['minimax-h3-t2v', 'minimax-h3'],
      ['ltx-2.5-t2v', 'ltx-2.5-i2v'],
      ['wan-3.0-t2v', 'wan-3.0'],
      ['wan-3.0-prime-t2v', 'wan-3.0-prime'],
    ]
    for (const [t2v, i2v] of pairs) {
      expect(videoTwin(animatePickerModels(), t2v)).toBe(i2v)
      expect(videoTwin(videoPickerModels(), i2v)).toBe(t2v)
      expect(modelForOp('video', 'animate', t2v)).toBe(i2v)
      expect(modelForOp('video', 'generate', i2v)).toBe(t2v)
      expect(videoPickOffLane('animate', t2v)).toBeUndefined()
      expect(videoPickOffLane('generate', i2v)).toBeUndefined()
    }
  })

  it('a model that runs both ways stays itself', () => {
    expect(modelForOp('video', 'animate', 'wan-2.2-720p')).toBe('wan-2.2-720p')
    expect(modelForOp('video', 'generate', 'wan-2.2-720p')).toBe('wan-2.2-720p')
    expect(videoPickOffLane('generate', 'wan-2.2-720p')).toBeUndefined()
  })

  it('an image to video model without a twin is never another model in Video: it is held', () => {
    for (const id of ['seedance-2.5', 'wan-3.0-spicy', 'minimax-h3-singularity', 'minimax-h3-ref']) {
      expect(videoTwin(videoPickerModels(), id)).toBeUndefined()
      expect(videoPickOffLane('generate', id)?.id).toBe(id)
    }
  })

  it('no pick, and a model no picker lists any more, keep the standard as before', () => {
    expect(videoPickOffLane('animate', '')).toBeUndefined()
    expect(videoPickOffLane('generate', 'a-model-the-server-retired')).toBeUndefined()
    expect(modelForOp('video', 'animate', 'a-model-the-server-retired')).toBe('minimax-h3')
  })

  it('the line names the model and what to do, in either direction', () => {
    expect(offLaneVideoLine('Seedance 2.5', 'video')).toBe('Seedance 2.5 needs a start image. Pick a model for Video, or use it in Animate.')
    expect(offLaneVideoLine('Some T2V', 'animate')).toBe("Some T2V can't start from an image. Pick a model for Animate.")
  })
})

describe('cloud: the chip shows what runs', () => {
  const show = (intent: 'video' | 'animate', pick: string) => {
    useCreateStore.setState({
      backend: 'cloud', mode: 'video', videoSubMode: intent === 'animate' ? 'i2v' : 't2v', removebg: false, utilityOp: null, cloudOp: null,
      cloudVideoModel: pick, cloudImageModel: '', cloudOpModel: '',
    })
    render(<ModelChip />)
  }

  it('Animate with LTX 2.5 picked in Video shows LTX 2.5, not MiniMax H3', () => {
    show('animate', 'ltx-2.5-t2v')
    expect(screen.getByRole('button', { name: /LTX 2\.5/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /MiniMax H3/ })).toBeNull()
  })

  it('Video with Seedance 2.5 picked in Animate shows Seedance 2.5, not the standard', () => {
    show('video', 'seedance-2.5')
    expect(screen.getByRole('button', { name: /Seedance 2\.5/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /MiniMax H3/ })).toBeNull()
  })
})

describe('cloud: switching tabs', () => {
  beforeEach(() => {
    useCreateStore.setState({ backend: 'cloud', cloudStudioOptions: {}, cloudVideoModel: '', isGenerating: false })
    useCreateStore.getState().setIntent('video')
  })

  it('the pick itself stays, so the way back finds it again', () => {
    const s = useCreateStore.getState()
    s.setCloudVideoModel('wan-3.0-t2v')
    s.setIntent('animate')
    expect(useCreateStore.getState().cloudVideoModel).toBe('wan-3.0-t2v')
    expect(modelForOp('video', 'animate', useCreateStore.getState().cloudVideoModel)).toBe('wan-3.0')
    s.setIntent('video')
    expect(modelForOp('video', 'generate', useCreateStore.getState().cloudVideoModel)).toBe('wan-3.0-t2v')
  })

  it('resolution, length and aspect travel to the twin, both ways', () => {
    const s = useCreateStore.getState()
    s.setCloudVideoModel('wan-3.0-t2v')
    s.setCloudStudioOptions({ resolution: '1080p', duration: 12, aspect_ratio: '9:16' })
    s.setIntent('animate')
    expect(useCreateStore.getState().cloudStudioOptions).toEqual({ resolution: '1080p', duration: 12, aspect_ratio: '9:16' })
    s.setIntent('video')
    expect(useCreateStore.getState().cloudStudioOptions).toEqual({ resolution: '1080p', duration: 12, aspect_ratio: '9:16' })
  })

  it('a value the twin does not take stays behind, the rest goes along', () => {
    const s = useCreateStore.getState()
    s.setCloudVideoModel('minimax-h3-t2v')
    s.setCloudStudioOptions({ resolution: '768p', aspect_ratio: '21:9' })
    s.setIntent('animate')
    expect(useCreateStore.getState().cloudStudioOptions).toEqual({ resolution: '768p' })
  })

  it('another model of the list still starts from its own values', () => {
    const s = useCreateStore.getState()
    s.setIntent('animate')
    s.setCloudVideoModel('wan-3.0')
    s.setCloudStudioOptions({ resolution: '1080p' })
    s.setCloudVideoModel('ltx-2.5-i2v')
    expect(useCreateStore.getState().cloudStudioOptions).toEqual({})
  })
})

describe('this computer: the installed files', () => {
  it('Wan 2.2 text to video goes to Wan 2.2 image to video, and back', () => {
    const list = local(WAN21_I2V, WAN22_T2V, WAN22_I2V, SVD)
    expect(laneVideoModel(list, WAN22_T2V, 'animate')).toBe(WAN22_I2V)
    expect(laneVideoModel(list, WAN22_I2V, 'video')).toBe(WAN22_T2V)
    expect(laneVideoSwapLine(list, WAN22_T2V, 'animate', pretty)).toBeNull()
  })

  it('Wan 2.1 is no twin of Wan 2.2, though both read as Wan 14B', () => {
    const list = local(WAN21_I2V, WAN22_T2V)
    expect(laneVideoModel(list, WAN22_T2V, 'animate')).toBe(WAN21_I2V)
    expect(laneVideoSwapLine(list, WAN22_T2V, 'animate', pretty))
      .toBe(`${pretty(WAN22_T2V)} can't start from an image, so Animate runs ${pretty(WAN21_I2V)}. Pick another model in the list.`)
  })

  it('a twin by its words where the names differ by more than t2v and i2v', () => {
    const list = local(SVD, WAN21_T2V, WAN21_I2V)
    expect(laneVideoModel(list, WAN21_T2V, 'animate')).toBe(WAN21_I2V)
  })

  it('a model that runs both ways stays itself', () => {
    const list = local(LTX, WAN22_I2V)
    expect(laneVideoModel(list, LTX, 'animate')).toBe(LTX)
    expect(laneVideoSwapLine(list, LTX, 'animate', pretty)).toBeNull()
  })

  it('an image to video model without a twin: Video names the model it runs instead', () => {
    const list = local(SVD, WAN22_T2V)
    expect(laneVideoModel(list, SVD, 'video')).toBe(WAN22_T2V)
    expect(laneVideoSwapLine(list, SVD, 'video', pretty))
      .toBe(`${pretty(SVD)} needs a start image, so Video runs ${pretty(WAN22_T2V)}. Pick another model in the list.`)
  })
})

describe('this computer: switching tabs', () => {
  it('size and length stay with the same family, a new family brings its own', () => {
    useCreateStore.setState({ backend: 'local', videoModelList: local(WAN22_T2V, WAN22_I2V, SVD), videoModel: WAN22_T2V })
    const s = useCreateStore.getState()
    s.setIntent('video')
    useCreateStore.setState({ width: 480, height: 832, frames: 49, fps: 16 })
    s.setIntent('animate')
    let st = useCreateStore.getState()
    expect([st.width, st.height, st.frames, st.fps]).toEqual([480, 832, 49, 16])
    s.setIntent('video')
    st = useCreateStore.getState()
    expect([st.width, st.height, st.frames, st.fps]).toEqual([480, 832, 49, 16])

    // Only SVD can start from a picture now: another family, its own values.
    useCreateStore.setState({ videoModelList: local(WAN22_T2V, SVD) })
    s.setIntent('animate')
    st = useCreateStore.getState()
    expect([st.width, st.height, st.frames]).not.toEqual([480, 832, 49])
  })
})
