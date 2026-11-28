/**
 * A85 (GitHub #276, 28.11.2026): a ComfyUI on the processor ran out of system
 * memory, and Create showed torch's allocator line as it came.
 *
 * Run: npx vitest run src/lib/__tests__/comfy-cpu-memory-a85.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  CPU_RUN_OVERHEAD_BYTES, cpuFit, cpuFitLine, cpuMemoryFailureText, cpuRunNeedBytes, cpuWeightFactor,
  isCpuAllocatorError, nodeTypeInMessage, smallerModelHint, statsRam, statsSayCpu, type CpuPlan,
} from '../comfy-cpu-memory'

const GIB = 1024 ** 3
// The reporter's line, word for word as Create showed it (without the prefix).
const REPORTED = '[enforce fail at alloc_cpu.cpp:117] data. DefaultCPUAllocator: not enough memory: you tried to allocate 3276800 bytes. (CheckpointLoaderSimple)'
// The same failure on Linux and macOS.
const POSIX = "[enforce fail at alloc_cpu.cpp:118] . DefaultCPUAllocator: can't allocate memory: you tried to allocate 26214400 bytes. Error code 12 (Cannot allocate memory)"

// /system_stats of ComfyUI 0.44.2 started with --cpu on 28.11.2026 (shortened).
const CPU_STATS = {
  system: { os: 'darwin', ram_total: 51539607552, ram_free: 21608316928, comfyui_version: '0.44.2' },
  devices: [{ name: 'cpu', type: 'cpu', index: null, vram_total: 51539607552, vram_free: 21608316928 }],
}
const CUDA_STATS = {
  system: { ram_total: 34359738368, ram_free: 20000000000 },
  devices: [{ name: 'cuda:0 NVIDIA GeForce RTX 3060 : cudaMallocAsync', type: 'cuda', vram_total: 12884901888 }],
}

describe('A85: is ComfyUI on the processor?', () => {
  it('its own /system_stats says so for every ComfyUI, also one LU did not start', () => {
    expect(statsSayCpu(CPU_STATS)).toBe(true)
    expect(statsRam(CPU_STATS)).toEqual({ totalBytes: 51539607552, freeBytes: 21608316928 })
  })
  it('COUNTER-CHECK: a card is no processor, and an empty answer is no answer', () => {
    expect(statsSayCpu(CUDA_STATS)).toBe(false)
    expect(statsSayCpu({ devices: [] })).toBeNull()
    expect(statsSayCpu(null)).toBeNull()
    expect(statsRam({ system: {} })).toBeNull()
  })
})

describe('A85: what a run needs on the processor', () => {
  it('matches the measured run: a 2.13 GB fp16 checkpoint took 8.3 GB (10.4 GB RSS less the 2.1 GB mapped file)', () => {
    const need = cpuRunNeedBytes([{ filename: 'Realistic_Vision_V6.0_NV_B1_fp16.safetensors', bytes: 2132625894, role: 'model' }])
    expect(need / GIB).toBeGreaterThan(7.9)
    expect(need / GIB).toBeLessThan(8.7)
  })
  it('16-bit weights double, fp8 and GGUF stay, the text encoder stays fp16', () => {
    expect(cpuWeightFactor('flux1-dev.safetensors')).toBe(2)
    expect(cpuWeightFactor('qwen_image_2.1_fp8_e4m3fn.safetensors')).toBe(1)
    expect(cpuWeightFactor('wan2.2-Q4_K_M.gguf')).toBe(1)
    const need = cpuRunNeedBytes([
      { filename: 'flux1-dev.safetensors', bytes: 23 * GIB, role: 'model' },
      { filename: 't5xxl_fp16.safetensors', bytes: 9 * GIB, role: 'text_encoder' },
    ])
    expect(need).toBe(23 * 2 * GIB + 9 * GIB + CPU_RUN_OVERHEAD_BYTES)
  })
  it('fits, tight (more than is free, not more than there is) and too big', () => {
    const ram = { totalBytes: 32 * GIB, freeBytes: 20 * GIB }
    expect(cpuFit(10 * GIB, ram)).toBe('fits')
    expect(cpuFit(25 * GIB, ram)).toBe('tight')
    expect(cpuFit(55 * GIB, ram)).toBe('too-big')
  })
  it('names a smaller installed model with its size, else the largest file size that fits', () => {
    const installed = [
      { name: 'flux1-dev.safetensors', bytes: 23 * GIB },
      { name: 'sd_xl_base_1.0.safetensors', bytes: 6.5 * GIB },
      { name: 'Realistic_Vision_V6.0_NV_B1_fp16.safetensors', bytes: 2.1 * GIB },
    ]
    expect(smallerModelHint(24 * GIB, installed, 'flux1-dev.safetensors')).toBe('sd_xl_base_1.0 (6.5 GB)')
    expect(smallerModelHint(24 * GIB, [], 'flux1-dev.safetensors')).toBe('a model file of 10 GB or less')
    expect(smallerModelHint(3 * GIB, [], 'x')).toBeNull()
  })
})

const plan = (over: Partial<CpuPlan> = {}): CpuPlan => ({
  model: 'flux1-dev.safetensors', needBytes: 55 * GIB, ram: { totalBytes: 32 * GIB, freeBytes: 20 * GIB },
  fit: 'too-big', smaller: 'sd_xl_base_1.0 (6.5 GB)', isWindows: true, ...over,
})

describe('A85: the line before the run', () => {
  it('too big: says the need, the machine, a smaller model with size, a card, and the page file on Windows', () => {
    const line = cpuFitLine(plan())
    expect(line).toBe('flux1-dev needs about 55 GB of memory on the processor, more than the 32 GB this computer has, so the run would fail. Pick sd_xl_base_1.0 (6.5 GB), or render on a graphics card. A larger Windows page file lets it start, but very slowly.')
  })
  it('tight: says what is free and that the chat model goes', () => {
    expect(cpuFitLine(plan({ fit: 'tight', needBytes: 25 * GIB, isWindows: false }))).toBe('flux1-dev needs about 25 GB of memory on the processor, and 20 GB of 32 GB are free. LU unloads the chat model before the run. Close other programs too, or pick sd_xl_base_1.0 (6.5 GB).')
  })
  it('COUNTER-CHECK: a model that fits gets no line', () => {
    expect(cpuFitLine(plan({ fit: 'fits' }))).toBe('')
    expect(cpuFitLine(null)).toBe('')
  })
})

describe('A85: the allocator line never reaches the user', () => {
  it('recognises the reported line and its Linux/macOS form', () => {
    expect(isCpuAllocatorError(REPORTED)).toBe(true)
    expect(isCpuAllocatorError(POSIX)).toBe(true)
    expect(nodeTypeInMessage(REPORTED)).toBe('CheckpointLoaderSimple')
  })
  it('COUNTER-CHECK: a card running out of memory is something else', () => {
    expect(isCpuAllocatorError('CUDA out of memory. Tried to allocate 2.00 GiB')).toBe(false)
    expect(isCpuAllocatorError('Allocation on device')).toBe(false)
  })
  it('the message for the reporter: processor, loading, the need, a smaller model, a card, the page file, and no allocator words', () => {
    const text = cpuMemoryFailureText({ nodeType: 'CheckpointLoaderSimple', onCpu: true, plan: plan(), isWindows: true })
    expect(text).toBe('ComfyUI runs this model on the processor, and the computer ran out of memory while it loaded the model. This model needs about 55 GB there, the computer has 32 GB. Pick sd_xl_base_1.0 (6.5 GB), or render on a graphics card. Letting Windows manage the page file also helps.')
    expect(text).not.toMatch(/alloc|enforce|bytes|DefaultCPU/i)
  })
  it('holds for every loader, and a failure in the sampler asks for a smaller size', () => {
    for (const node of ['VAELoader', 'UNETLoader', 'CLIPLoader', 'DualCLIPLoader', 'UnetLoaderGGUF']) {
      expect(cpuMemoryFailureText({ nodeType: node, onCpu: true, isWindows: false })).toContain('while it loaded the model')
    }
    expect(cpuMemoryFailureText({ nodeType: 'KSampler', onCpu: true, isWindows: false })).toBe('ComfyUI runs this model on the processor, and the computer ran out of memory during the run. Pick a smaller size or a smaller model, or render on a graphics card.')
  })
  it('a ComfyUI on a card that runs out of system memory is not told it ran on the processor', () => {
    const text = cpuMemoryFailureText({ nodeType: 'CheckpointLoaderSimple', onCpu: false, isWindows: true })
    expect(text).toBe('The computer ran out of system memory while it loaded the model. Pick a smaller model. Letting Windows manage the page file also helps.')
  })
})
