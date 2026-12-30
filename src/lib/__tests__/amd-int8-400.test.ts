/**
 * GH #400: an int8 model on an AMD card without int8 support ended in AMD's
 * raw error line.
 *
 * Run: npx vitest run src/lib/__tests__/amd-int8-400.test.ts
 */
import { describe, it, expect } from 'vitest'
import { amdInt8FailureText, isAmdInt8Error, NO_INT8_MODELS } from '../amd-int8'
import { getImageBundles, getVideoBundles } from '../../api/model-bundles'

// The reporter's line, word for word.
const REPORTED = 'CUDA error: HIPBLAS_STATUS_INVALID_VALUE when calling `hipblasLtMatmulAlgoGetHeuristic( ltHandle, computeDesc.descriptor(), Adesc.descriptor(), Bdesc.descriptor(), Cdesc.descriptor(), Cdesc.descriptor(), preference.descriptor(), 1, &heuristicResult, &returnedResult)` (SamplerCustomAdvanced)'

describe('GH #400: int8 on an AMD card without int8 support', () => {
  it('knows the reported line, and nothing next to it', () => {
    expect(isAmdInt8Error(REPORTED)).toBe(true)
    for (const other of [
      'CUDA error: invalid argument\nSearch for `hipErrorInvalidValue\'',
      'CUDA error: HIPBLAS_STATUS_INVALID_VALUE when calling `hipblasSgemm(...)`',
      'HIP out of memory. Tried to allocate 2.00 GiB', 'CUDA error: unknown error', '', undefined, null,
    ]) expect(isAmdInt8Error(other)).toBe(false)
  })

  it('says what it is, what it is not and what to do, without the raw words', () => {
    for (const kind of ['image', 'video', 'other'] as const) {
      const text = amdInt8FailureText(kind)
      expect(text).toContain('is an int8 file')
      expect(text).toContain('Close it and start ComfyUI from Create in LU')
      expect(text).toContain('ComfyUI GPU to Force CPU')
      expect(text).not.toMatch(/hipblas|cuda|descriptor/i)
    }
    expect(amdInt8FailureText('video')).toContain('FramePack F1 or Wan 2.2 · TI2V 5B')
    expect(amdInt8FailureText('image')).toContain('Juggernaut XL or Z-Image Turbo')
  })

  it('every model it names is one LU offers, and none of its files is int8', () => {
    const offered = { image: getImageBundles(), video: getVideoBundles() }
    for (const kind of ['image', 'video'] as const) {
      for (const name of NO_INT8_MODELS[kind]) {
        const bundle = offered[kind].find((b) => b.name.startsWith(name))
        expect(bundle, name).toBeDefined()
        expect(bundle!.files.map((f) => f.filename).filter((f) => /int8/i.test(f ?? '')), name).toEqual([])
      }
    }
    // The counter-check: a bundle with int8 files is seen as one.
    expect(offered.video.find((b) => b.name.startsWith('LTX 2.5'))!.files.some((f) => /int8/i.test(f.filename ?? ''))).toBe(true)
  })
})
