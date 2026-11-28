/**
 * A85 (GitHub #276): the plan of a run on the processor, from what ComfyUI
 * and the disk say.
 *
 * Run: npx vitest run src/api/__tests__/comfy-cpu-plan-a85.test.ts
 */
import { describe, it, expect } from 'vitest'
import { bundleCompanions, combineCpuFacts, planFrom } from '../comfy-cpu-plan'
import { getImageBundles } from '../model-bundles'
import type { ClassifiedModel } from '../comfyui'

const GIB = 1024 ** 3
const CPU_STATS = { system: { ram_total: 32 * GIB, ram_free: 20 * GIB }, devices: [{ name: 'cpu', type: 'cpu' }] }
const CUDA_STATS = { system: { ram_total: 32 * GIB, ram_free: 20 * GIB }, devices: [{ name: 'cuda:0 NVIDIA GeForce RTX 3060', type: 'cuda' }] }

describe('A85: on the processor, also for a ComfyUI LU did not start', () => {
  it('LU did not start it, ComfyUI says cpu: on the processor, said by ComfyUI (red before the fix: no banner)', () => {
    expect(combineCpuFacts(false, CPU_STATS)).toEqual({ onCpu: true, reportedByComfy: true, ram: { totalBytes: 32 * GIB, freeBytes: 20 * GIB } })
  })
  it('LU started it with --cpu: on the processor, LU knows why', () => {
    expect(combineCpuFacts(true, CPU_STATS).reportedByComfy).toBe(false)
    expect(combineCpuFacts(true, null).onCpu).toBe(true)
  })
  it('COUNTER-CHECK: a card is a card, and no answer claims nothing', () => {
    expect(combineCpuFacts(false, CUDA_STATS).onCpu).toBe(false)
    expect(combineCpuFacts(false, null)).toEqual({ onCpu: false, reportedByComfy: false, ram: null })
  })
})

describe('A85: the plan', () => {
  const model = (name: string, over: Partial<ClassifiedModel> = {}) => ({ name, type: 'flux', source: 'diffusion_model', ...over }) as ClassifiedModel

  it('a catalogue model brings its text encoder and VAE into the sum', () => {
    const bundle = getImageBundles().find((b) => b.files.some((f) => f.subfolder === 'text_encoders') && b.files.some((f) => f.subfolder === 'diffusion_models'))!
    const main = bundle.files.find((f) => f.subfolder === 'diffusion_models')!.filename!
    const companions = bundleCompanions(main)
    expect(companions.some((c) => c.role === 'text_encoder')).toBe(true)
    expect(companions.every((c) => c.filename !== main)).toBe(true)
  })
  it('a checkpoint with the text encoder inside counts it once', () => {
    const companions = [{ filename: 't5xxl_fp16.safetensors', bytes: 9 * GIB, role: 'text_encoder' as const }]
    const ram = { totalBytes: 64 * GIB, freeBytes: 60 * GIB }
    const base = { modelBytes: 10 * GIB, companions, ram, installed: [], isWindows: true }
    const separate = planFrom({ model: model('x.safetensors'), ...base })
    const inside = planFrom({ model: model('x.safetensors', { parts: { textEncoder: true, vae: true } }), ...base })
    expect(separate.needBytes - inside.needBytes).toBe(9 * GIB)
  })
  it('the reporter-sized case: a 23 GB 16-bit model on 32 GB is too big and names a smaller installed one', () => {
    const plan = planFrom({
      model: model('flux1-dev.safetensors'), modelBytes: 23 * GIB, companions: [],
      ram: { totalBytes: 32 * GIB, freeBytes: 26 * GIB },
      installed: [{ name: 'flux1-dev.safetensors', bytes: 23 * GIB }, { name: 'sd_xl_base_1.0.safetensors', bytes: 6.5 * GIB }],
      isWindows: true,
    })
    expect(plan.fit).toBe('too-big')
    expect(plan.smaller).toBe('sd_xl_base_1.0 (6.5 GB)')
  })
  it('COUNTER-CHECK: a model that fits suggests nothing', () => {
    const plan = planFrom({ model: model('sd15.safetensors'), modelBytes: 2 * GIB, companions: [], ram: { totalBytes: 32 * GIB, freeBytes: 26 * GIB }, installed: [], isWindows: false })
    expect(plan.fit).toBe('fits')
    expect(plan.smaller).toBeNull()
  })
})
