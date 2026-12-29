/**
 * The graphics card ran out of memory in the middle of an answer (A188).
 *
 * Discord, 27.12.2026 (RTX 5060, 8 GB): "decode() failed:
 * vk::Device::allocateMemory: ErrorOutOfDeviceMemory". The engine is alive,
 * it answers the request with HTTP 500 and this text, and the chat showed it
 * as it came. Every backend has its own spelling, so they are listed: a bare
 * "out of memory" can also be the computer's RAM, and that is another advice.
 */
import { detailOf, withDetail } from './error-text'

const CARD_FULL = [
  // Vulkan. ErrorOutOfHostMemory is RAM and is not meant.
  /ErrorOutOfDeviceMemory|ERROR_OUT_OF_DEVICE_MEMORY/i,
  // CUDA, HIP/ROCm.
  /\b(cuda|hip|rocm)\b[^\n]{0,80}out of memory/i,
  /CUDA_ERROR_OUT_OF_MEMORY|hipErrorOutOfMemory/i,
  // ggml, when a buffer on the card could not be made.
  /failed to allocate (vulkan|cuda|rocm|hip|sycl)\d* buffer/i,
]

export const GRAPHICS_MEMORY_SENTENCE =
  'The graphics card ran out of memory, so the answer stopped here. Other programs use the card too, ' +
  'for example a game or a video in the browser. Closing them helps, and so does a smaller context or ' +
  'fewer layers of the model on the card.'

export function isGraphicsMemoryError(err: unknown): boolean {
  // A start that failed is a plain string from the app with its own words.
  if (typeof err === 'string') return false
  const text = detailOf(err)
  return CARD_FULL.some((re) => re.test(text))
}

/** The sentence with the engine's own words under it, or null. */
export function explainGraphicsMemory(err: unknown): string | null {
  return isGraphicsMemoryError(err) ? withDetail(GRAPHICS_MEMORY_SENTENCE, err) : null
}
