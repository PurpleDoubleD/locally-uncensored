/**
 * 3.1.4: Character Studio trains for five bases. The table in
 * lib/train-bases.ts and the Rust trainer (`TrainBase` in trainer.rs) must
 * name the same files, sizes and floors, and the Use shelf must find a
 * character of every base and run it on that base's family.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { TRAIN_BASES, trainBase, trainBaseBlock, trainBaseBlockShort, trainBaseNote, isTrainBaseId } from '../train-bases'
import { parseLocalCharacterLora, parseLocalStyleLora, missingTrainerBases, missingBasesLine, TRAINER_BASE_FILES } from '../../api/trainer'
import { knownLora } from '../lora-stack'
import { characterBaseModel, characterRunBlock } from '../character-base'
import { characterThisWouldReplace } from '../../stores/trainReplaceStore'
import type { ClassifiedModel } from '../../api/comfyui'

const rust = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src-tauri', 'src', 'commands', 'trainer.rs'), 'utf8')
const macRust = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src-tauri', 'src', 'commands', 'mlx_train.rs'), 'utf8')

describe('the base table', () => {
  it('has Z-Image first and as the default, and its files are the ones of before', () => {
    expect(TRAIN_BASES[0].id).toBe('zimage')
    expect(trainBase('zimage').files.map((f) => f.filename)).toEqual(['z_image_bf16.safetensors', 'qwen_3_4b.safetensors', 'ae.safetensors'])
    expect(TRAINER_BASE_FILES).toBe(trainBase('zimage').files)
    expect(isTrainBaseId('krea2')).toBe(true)
    expect(isTrainBaseId('sdxl')).toBe(false)
  })

  it('names every file and size the Rust trainer downloads, with a sha256 each', () => {
    for (const b of TRAIN_BASES) {
      expect(rust).toContain(`"${b.id}"`)
      for (const f of b.files) {
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(f.url.startsWith('https://huggingface.co/Comfy-Org/')).toBe(true)
        expect(f.url.endsWith(`/${f.filename}`)).toBe(true)
        const size = f.bytes.toLocaleString('en-US').replace(/,/g, '_')
        // Z-Image's three live in BASE_DOWNLOADS, the others in TrainBase::downloads.
        expect(rust).toContain(`("${f.filename}", "${f.subfolder}", ${size})`)
      }
    }
  })

  it('carries the floors of TrainBase::vram_floor_mib', () => {
    expect(rust).toContain('(TrainBase::Krea2, TrainPreset::Standard) => 15 * 1024')
    expect(rust).toContain('(TrainBase::Krea2, TrainPreset::LowVram) => 11 * 1024')
    expect(trainBase('krea2').vramGb).toEqual({ standard: 15, lowVram: 11 })
    expect(trainBase('flux2klein').vramGb).toEqual(trainBase('zimage').vramGb)
    expect(TRAIN_BASES.filter((b) => b.vramMeasured).map((b) => b.id)).toEqual(['zimage'])
  })

  it('refuses on each trainer exactly what the Rust side refuses', () => {
    expect(TRAIN_BASES.filter((b) => b.cudaBlock).map((b) => b.id)).toEqual(['qwenimage21', 'ideogram4'])
    expect(TRAIN_BASES.filter((b) => b.macBlock).map((b) => b.id)).toEqual(['qwenimage21', 'ideogram4'])
    expect(rust).toContain('TrainBase::Qwen21 => Some("Qwen-Image 2.1 cannot be trained locally')
    expect(macRust).toContain('TrainBase::ZImage | TrainBase::Flux2Klein => None,')
    // Krea 2 on a Mac: the same 48 GB floor on both sides (29.11.2026).
    expect(trainBase('krea2').macMinRamGb).toBe(48)
    expect(macRust).toContain('pub(crate) const KREA2_MIN_RAM_GB: u32 = 48;')
    expect(macRust).toContain('"Krea 2 trains on a Mac with {KREA2_MIN_RAM_GB} GB of memory or more. This Mac has {have} GB."')
  })
})

describe('greyed with the reason, never dropped', () => {
  it('a card below the Low VRAM floor greys the base with the number', () => {
    expect(trainBaseBlock(trainBase('krea2'), false, 8)).toBe('Needs about 11 GB of graphics memory (estimate), this card has 8 GB.')
    expect(trainBaseBlock(trainBase('krea2'), false, 12)).toBeNull()
    expect(trainBaseBlock(trainBase('zimage'), false, 6)).toBe('Needs about 7.5 GB of graphics memory, this card has 6 GB.')
    expect(trainBaseBlock(trainBase('zimage'), false, null)).toBeNull()
  })

  it('a Mac has no card number, only its trainer', () => {
    expect(trainBaseBlock(trainBase('flux2klein'), true, null)).toBeNull()
    // 3.1.4 (29.11.): Krea 2 passed a real run on a 48 GB Mac and trains
    // there from 48 GB; below that the row is greyed with the number.
    expect(trainBaseBlock(trainBase('krea2'), true, null, 48)).toBeNull()
    expect(trainBaseBlock(trainBase('krea2'), true, null, 64)).toBeNull()
    expect(trainBaseBlock(trainBase('krea2'), true, null, null)).toBeNull()
    expect(trainBaseBlock(trainBase('krea2'), true, null, 32)).toBe('Krea 2 trains on a Mac with 48 GB of memory or more. This Mac has 32 GB.')
    expect(trainBaseBlockShort(trainBase('krea2'), true, null, 32)).toBe('Needs a Mac with 48 GB')
    expect(trainBaseBlock(trainBase('zimage'), true, null, 16)).toBeNull()
    expect(trainBaseBlock(trainBase('flux2klein'), true, null, 16)).toBeNull()
    expect(trainBaseBlockShort(trainBase('krea2'), false, 16)).toBeNull()
    expect(trainBaseBlock(trainBase('qwenimage21'), true, null)).toContain('no Qwen-Image 2.1 trainer')
  })

  it('names the licenses that limit use', () => {
    expect(trainBaseNote(trainBase('krea2'), false)).toContain('free up to $1M yearly revenue')
    expect(trainBase('ideogram4').license?.name).toBe('Ideogram Non-Commercial Model Agreement')
    expect(trainBase('qwenimage21').license?.note).toContain('no commercial use')
    expect(trainBase('flux2klein').license).toBeNull()
    expect(trainBaseNote(trainBase('zimage'), false)).toBe('')
  })
})

describe('the file names', () => {
  it('a character of every base is read, with its base', () => {
    expect(parseLocalCharacterLora('char_anna_zimage.safetensors')).toEqual({ file: 'char_anna_zimage.safetensors', trigger: 'anna', base: 'zimage' })
    expect(parseLocalCharacterLora('sub/char_anna_b_flux2klein.safetensors')).toMatchObject({ trigger: 'anna_b', base: 'flux2klein' })
    expect(parseLocalCharacterLora('sub\\char_Tom_krea2.safetensors')).toMatchObject({ trigger: 'Tom', base: 'krea2' })
    expect(parseLocalCharacterLora('CHAR_MIA_KREA2.SAFETENSORS')).toMatchObject({ trigger: 'MIA', base: 'krea2' })
    expect(parseLocalCharacterLora('char_anna_sdxl.safetensors')).toBeNull()
    expect(parseLocalStyleLora('style_ink_flux2klein.safetensors')).toMatchObject({ name: 'ink', base: 'flux2klein' })
  })

  it('every base runs on its own family', () => {
    expect(knownLora('char_anna_zimage.safetensors')).toEqual({ family: 'zimage', familyLabel: 'Z-Image' })
    expect(knownLora('char_anna_flux2klein.safetensors')).toEqual({ family: 'flux2', familyLabel: 'FLUX.2 Klein 4B' })
    expect(knownLora('char_anna_krea2.safetensors')).toEqual({ family: 'krea2', familyLabel: 'Krea 2' })
    expect(knownLora('char_anna_qwenimage21.safetensors')).toEqual({ family: 'qwenimage', familyLabel: 'Qwen-Image 2.1' })
    expect(knownLora('char_anna_ideogram4.safetensors')).toBeNull()
  })

  it('a new run replaces only the character of the same base', () => {
    const shelf = [{ triggerWord: 'anna', id: 'local:char_anna_zimage.safetensors' }]
    expect(characterThisWouldReplace('anna', shelf, 'zimage')).toBe('anna')
    expect(characterThisWouldReplace('Anna', shelf, 'flux2klein')).toBeNull()
    expect(characterThisWouldReplace('anna', [{ triggerWord: 'anna' }])).toBe('anna')
  })
})

describe('the Use shelf picks the model of the base', () => {
  const m = (name: string, type: ClassifiedModel['type'], loraFamily?: ClassifiedModel['type']) => ({ name, type, ...(loraFamily ? { loraFamily } : {}) })

  it('FLUX.2 Klein prefers the distilled Klein 4B over FLUX.2 dev', () => {
    const list = [m('flux2_dev_fp8.safetensors', 'flux2'), m('flux-2-klein-4b.safetensors', 'flux2'), m('z_image_turbo.safetensors', 'zimage')]
    expect(characterBaseModel('char_anna_flux2klein.safetensors', list, 'z_image_turbo.safetensors')?.name).toBe('flux-2-klein-4b.safetensors')
  })

  it('Krea 2 prefers Turbo, the model Krea recommends using it with', () => {
    const list = [m('krea2_raw_bf16.safetensors', 'krea2'), m('krea2_turbo_fp8_scaled.safetensors', 'krea2')]
    expect(characterBaseModel('char_anna_krea2.safetensors', list, '')?.name).toBe('krea2_turbo_fp8_scaled.safetensors')
  })

  it('Z-Image keeps the picked model as before', () => {
    const list = [m('z_image_bf16.safetensors', 'zimage'), m('moody_zimage_mix.safetensors', 'zimage')]
    expect(characterBaseModel('char_anna_zimage.safetensors', list, 'moody_zimage_mix.safetensors')?.name).toBe('moody_zimage_mix.safetensors')
  })

  it('the Mac\'s Klein pack runs a FLUX.2 Klein character', () => {
    const list = [m('MLX FLUX.2 klein 4B', 'sdxl', 'flux2'), m('MLX Z-Image Turbo', 'zimage')]
    expect(characterBaseModel('char_anna_flux2klein.safetensors', list, 'MLX Z-Image Turbo')?.name).toBe('MLX FLUX.2 klein 4B')
    expect(characterRunBlock('char_anna_flux2klein.safetensors', 'sdxl', true, 'flux2')).toBeNull()
    expect(characterRunBlock('char_anna_flux2klein.safetensors', 'zimage', true)).toBe('This character was trained for FLUX.2 Klein 4B. Pick a FLUX.2 Klein 4B model to use it.')
  })
})

describe('the download line', () => {
  it('names the base and only what is missing', () => {
    const files = trainBase('flux2klein').files
    const missing = missingTrainerBases({ dit: null, textEncoder: '/m/qwen_3_4b.safetensors', vae: null, missingBases: [
      { filename: files[0].filename, bytes: files[0].bytes }, { filename: files[2].filename, bytes: files[2].bytes },
    ] }, 'flux2klein')
    expect(missing.map((f) => f.filename)).toEqual(['flux-2-klein-base-4b.safetensors', 'flux2-vae.safetensors'])
    expect(missingBasesLine(missing, 'flux2klein')).toBe('Missing for FLUX.2 Klein 4B training: FLUX.2 Klein base model, VAE (about 7.5 GB, one time).')
    expect(missingBasesLine([], 'zimage')).toBe('Z Image training base files are missing (about 19 GB, one time).')
  })
})
