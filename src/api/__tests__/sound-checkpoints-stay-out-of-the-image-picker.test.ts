/**
 * Side find of 3.1.9: a file ace_music_v1_flash_* in models/checkpoints was
 * classified 'unknown', and 'unknown' is offered in the image picker, so a
 * music checkpoint stood among the image models and failed there. Sound
 * checkpoints LU has no lane for (ACE Music, Stable Audio, AudioLDM,
 * MusicGen) are now 'audio', which no picker offers. ACE Step and YuE2 stay
 * in the music picker.
 *
 * Run: npx vitest run src/api/__tests__/sound-checkpoints-stay-out-of-the-image-picker.test.ts
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend')>()
  return { ...actual, localFetch: vi.fn(), comfyuiUrl: (p: string) => `http://test${p}` }
})

import { classifyModel, getAudioModels, getImageModels, isImageModelType, isMusicModelType, isVideoModelType } from '../comfyui'
import { localFetch } from '../backend'

const ACE_MUSIC = 'ace_music_v1_flash_fp16.safetensors'
const ACE_STEP = 'ace_step_1.5_turbo_aio.safetensors'
const SDXL = 'juggernautXL_v9.safetensors'

describe('sound checkpoints are not image models', () => {
  it.each([
    ACE_MUSIC, 'ACE-Music-v1-flash.safetensors', 'acemusic_v1.safetensors',
    'stable_audio_open_1.0.safetensors', 'stable-audio-open-small.safetensors',
    'audioldm2_music.safetensors', 'musicgen_small.safetensors',
  ])('%s is audio', (name) => {
    expect(classifyModel(name)).toBe('audio')
  })

  it('audio is no image, video or music lane', () => {
    expect(isImageModelType('audio')).toBe(false)
    expect(isVideoModelType('audio')).toBe(false)
    expect(isMusicModelType('audio')).toBe(false)
  })

  it('Gegenprobe: ACE Step stays ACE, an image model stays one, VACE stays VACE', () => {
    expect(classifyModel(ACE_STEP)).toBe('ace')
    expect(classifyModel(SDXL)).toBe('sdxl')
    expect(classifyModel('wan2.1_vace_14B_fp16.safetensors')).toBe('wanvace')
    expect(classifyModel('spacemusic_portrait_xl.safetensors')).not.toBe('audio')
  })

  it('the image picker leaves it out, the music picker keeps ACE Step', async () => {
    const checkpoints = [ACE_MUSIC, ACE_STEP, SDXL]
    vi.mocked(localFetch).mockImplementation(async (url: string) => {
      const body = String(url).includes('CheckpointLoaderSimple')
        ? { CheckpointLoaderSimple: { input: { required: { ckpt_name: [checkpoints] } } } }
        : {}
      return { ok: true, status: 200, json: async () => body } as never
    })
    const images = (await getImageModels().catch(() => [])).map((m) => m.name)
    expect(images).toContain(SDXL)
    expect(images).not.toContain(ACE_MUSIC)
    expect(images).not.toContain(ACE_STEP)
    expect((await getAudioModels()).map((m) => m.name)).toEqual([ACE_STEP])
  })
})
