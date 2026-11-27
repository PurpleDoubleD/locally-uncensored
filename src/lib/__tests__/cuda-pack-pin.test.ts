import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { BUILD_LLAMA, CUDA_PIN_FILE, cudaModuleMismatch, readCudaPackPin, readLlamaCommit } from '../../../scripts/check-pin-age.mjs'

// 314-CUDA: the CUDA module must come from the llama.cpp commit the engine is
// built from. The release runs `node scripts/check-pin-age.mjs --strict`,
// which stops on a module pinned for another commit.
describe('CUDA pack pin', () => {
  it('reads the pin and the engine commit from the tree', () => {
    const pin = readCudaPackPin(readFileSync(CUDA_PIN_FILE, 'utf8'))
    expect(pin.cuda).toMatch(/^\d+\.\d+\.\d+$/)
    expect(pin.published).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(pin.modules).toBeGreaterThanOrEqual(0)
    expect(pin.modules).toBeLessThanOrEqual(2)
    const engine = readLlamaCommit(readFileSync(BUILD_LLAMA, 'utf8'))
    expect(cudaModuleMismatch(pin, engine)).toBeNull()
  })

  it('stops a module of another commit and lets an empty pin pass', () => {
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    expect(cudaModuleMismatch({ cuda: '13.5.0', published: '2026-11-04', commit: a, modules: 1 }, b)).toMatch(/engine-cuda-pack\.yml/)
    expect(cudaModuleMismatch({ cuda: '13.5.0', published: '2026-11-04', commit: a, modules: 0 }, b)).toBeNull()
    expect(cudaModuleMismatch({ cuda: '13.5.0', published: '2026-11-04', commit: a, modules: 2 }, a)).toBeNull()
  })

  it('counts a built module per platform and refuses a pin without its names', () => {
    const src = `pub(crate) const CUDA_VERSION: &str = "13.5.0";
pub(crate) const CUDA_PUBLISHED: &str = "2026-11-04";
pub(crate) const CUDA_PACK_LLAMA_COMMIT: &str = "${'c'.repeat(40)}";
    module: Some(PackArchive {
    module: None,`
    expect(readCudaPackPin(src).modules).toBe(1)
    expect(() => readCudaPackPin('const X: &str = "1";')).toThrow(/CUDA_VERSION/)
    expect(() => readLlamaCommit('LLAMA_TAG=b1')).toThrow(/LLAMA_COMMIT/)
  })
})
