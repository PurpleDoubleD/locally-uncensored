import { afterEach, describe, expect, it, vi } from 'vitest'
import { HEIC_UNREADABLE, imageDimensions, isHeicPhoto, prepareChatImage } from '../chat-image-input'

// A93, 14.12.2026: an iPhone photo is HEIC. The chat refused a fresh one at the
// header scan, and a saved one could go out as it was, which no model reads.
// Pinned here: HEIC, AVIF and BMP are measured before decoding, redrawn as PNG
// or JPEG where the WebView decodes them, and a WebView that cannot gets one
// short sentence before anything is sent.

/** An ISO media file with the brand and 'ispe' boxes of the given sizes. */
function iso(brand: string, sizes: [number, number][]): Uint8Array<ArrayBuffer> {
  const parts: number[] = []
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  const text = (t: string) => [...t].map(c => c.charCodeAt(0))
  parts.push(...u32(24), ...text('ftyp'), ...text(brand), ...u32(0), ...text('mif1'), ...text('miaf'))
  for (const [w, h] of sizes) parts.push(...u32(20), ...text('ispe'), ...u32(0), ...u32(w), ...u32(h))
  return new Uint8Array(parts)
}

function bmp(width: number, height: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(54)
  data.set([66, 77], 0)
  const view = new DataView(data.buffer)
  view.setInt32(18, width, true); view.setInt32(22, -height, true)
  return data
}

function stubCanvas(bitmap: () => Promise<unknown>) {
  vi.stubGlobal('createImageBitmap', vi.fn(bitmap))
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn(), fillRect: vi.fn() }),
    toBlob: (cb: (b: Blob) => void, type: string) => cb(new Blob(['x'], { type })) }
  vi.stubGlobal('document', { createElement: () => canvas })
  vi.stubGlobal('FileReader', class { result = ''; onload?: () => void
    readAsDataURL() { this.result = 'data:image/png;base64,eA=='; this.onload?.() } })
}

afterEach(() => vi.unstubAllGlobals())

describe('A93: HEIC, AVIF and BMP in the chat', () => {
  it('measures a gridded HEIC by its largest item, before any decode', async () => {
    expect(await imageDimensions(new Blob([iso('heic', [[512, 512], [4032, 3024]])]))).toEqual({ width: 4032, height: 3024 })
    expect(await imageDimensions(new Blob([iso('avif', [[1200, 800]])]))).toEqual({ width: 1200, height: 800 })
    expect(await imageDimensions(new Blob([bmp(640, 480)]))).toEqual({ width: 640, height: 480 })
  })
  it('keeps the pixel cap for HEIC', async () => {
    await expect(imageDimensions(new Blob([iso('heic', [[20000, 20000]])]))).rejects.toThrow('32 megapixels')
  })
  it('knows a HEIC by its bytes, its type or its name', async () => {
    expect(await isHeicPhoto(new File([iso('heic', [])], 'x', { type: '' }))).toBe(true)
    expect(await isHeicPhoto(new File([new Uint8Array(4)], 'IMG_1.HEIC', { type: '' }))).toBe(true)
    expect(await isHeicPhoto(new File([new Uint8Array(4)], 'x.png', { type: 'image/png' }))).toBe(false)
  })
  it('redraws a fresh HEIC as PNG or JPEG where the WebView decodes it', async () => {
    const close = vi.fn()
    stubCanvas(async () => ({ width: 4032, height: 3024, close }))
    const file = new File([iso('heic', [[4032, 3024]])], 'IMG_0001.HEIC', { type: 'image/heic' })
    const out = await prepareChatImage(file)
    expect(out.mimeType).toBe('image/png')
    expect(out.data).toBe('eA==')
    expect(close).toHaveBeenCalled()
  })
  it('refuses a HEIC the WebView cannot decode, with one short sentence', async () => {
    stubCanvas(async () => { throw new DOMException('decode', 'InvalidStateError') })
    const file = new File([iso('heic', [[4032, 3024]])], 'IMG_0001.HEIC', { type: 'image/heic' })
    await expect(prepareChatImage(file)).rejects.toThrow(HEIC_UNREADABLE)
  })
})
