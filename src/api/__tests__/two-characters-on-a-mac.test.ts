/**
 * C55 on a Mac: two or three characters in one picture through the Mac's own
 * engine (mflux, Z-Image Turbo). mflux has no area prompt and no mask, so the
 * composition gets one prompt that places everyone, and each character a pass
 * of its own with its LoRA and its share of the width (Rust puts the passes
 * together, commands/image_mflux.rs).
 *
 * Run: npx vitest run src/api/__tests__/two-characters-on-a-mac.test.ts
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sent = vi.hoisted(() => [] as Array<{ cmd: string; args: Record<string, unknown> }>)
vi.mock('../mlx-invoke', () => ({
  invokeMedia: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    sent.push({ cmd, args })
    if (cmd === 'mlx_status') return { installed: true, running: true }
    if (cmd === 'mlx_image_models') return [{ id: 'z-image-turbo-4bit', family: 'mflux', sizeGB: 5.9 }]
    if (cmd === 'mlx_generate_progress') return { running: false, step: 0, steps: 0 }
    return { image_base64: 'AA==', width: 1344, height: 768 }
  }),
}))

import { mlxGenerate } from '../mlx-image'
import { castPasses, castScenePrompt, type CharacterRegion } from '../character-regions'

const anna: CharacterRegion = { lora: 'char_anna_zimage.safetensors', strength: 0.9, trigger: 'anna', prompt: 'white blouse, smiling', area: 'left' }
const boris: CharacterRegion = { lora: 'char_boris_zimage.safetensors', strength: 1, trigger: 'boris', prompt: 'leather jacket', area: 'right' }
const clara: CharacterRegion = { lora: 'char_clara_zimage.safetensors', strength: 1, trigger: 'clara', prompt: '', area: 'center' }

beforeEach(() => { sent.length = 0 })

describe('the composition prompt', () => {
  it('places every character by its own part, with no trigger word', () => {
    expect(castScenePrompt('two women at a cafe table', [anna, boris])).toBe(
      'two women at a cafe table. On the left, white blouse, smiling. On the right, leather jacket. Every head and face fully in the frame',
    )
  })

  it('asks for every face, so a scene of clothes does not crop the heads', () => {
    expect(castScenePrompt('two women in a park, upper body', [{ ...anna, prompt: 'in a red coat' }, boris])).toMatch(/\. Every head and face fully in the frame$/)
  })

  it('a character without a prompt of its own is still a person at its place', () => {
    expect(castScenePrompt('three friends in a park', [anna, clara, boris])).toContain('In the middle, a person')
  })
})

describe('the passes', () => {
  it('each character with its LoRA, its area prompt and its share of the width', () => {
    expect(castPasses([anna, boris], 'cafe')).toEqual([
      { name: 'char_anna_zimage.safetensors', strength: 0.9, prompt: 'anna, white blouse, smiling. cafe', x0: 0, x1: 0.5 },
      { name: 'char_boris_zimage.safetensors', strength: 1, prompt: 'boris, leather jacket. cafe', x0: 0.5, x1: 1 },
    ])
  })

  it('three stand in thirds, the same areas the ComfyUI masks use', () => {
    expect(castPasses([anna, clara, boris], 'park').map((p) => [p.x0, p.x1])).toEqual([[0, 1 / 3], [1 / 3, 2 / 3], [2 / 3, 1]])
  })
})

describe('the request to Rust', () => {
  it('carries the cast as Rust reads it', async () => {
    await mlxGenerate({ prompt: 'scene', model: 'z-image-turbo-4bit', cast: castPasses([anna, boris], 'cafe') })
    const call = sent.find((c) => c.cmd === 'mlx_generate')!
    expect(call.args.cast).toEqual([
      { name: 'char_anna_zimage.safetensors', strength: 0.9, prompt: 'anna, white blouse, smiling. cafe', x0: 0, x1: 0.5 },
      { name: 'char_boris_zimage.safetensors', strength: 1, prompt: 'boris, leather jacket. cafe', x0: 0.5, x1: 1 },
    ])
  })

  it('a run without a cast sends none', async () => {
    await mlxGenerate({ prompt: 'a fox', model: 'z-image-turbo-4bit' })
    expect(sent.find((c) => c.cmd === 'mlx_generate')!.args).not.toHaveProperty('cast')
  })
})

describe('the Mac render path of Create', () => {
  const src = readFileSync(join(__dirname, '../../hooks/useCreate.ts'), 'utf8')

  it('hands a cast to the engine with the composition prompt, and nothing else changes', () => {
    expect(src).toContain('const cast = opts.regions?.length ? castPasses(opts.regions, prompt) : null')
    expect(src).toMatch(/prompt: cast \? castScenePrompt\(prompt, opts\.regions!\) : macRefs/)
    expect(src).toContain('...(cast ? { cast } : {}),')
  })

  it('a cast is no longer refused on a Mac', () => {
    expect(src).not.toContain('CAST_NOT_ON_MAC')
  })
})
