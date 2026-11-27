import { describe, it, expect } from 'vitest'
import { joinWavs, wavSeconds } from '../wav-join'

/** A PCM WAV of `samples` 16-bit frames, each the value `fill`. */
function wav(samples: number, fill: number, opts: { rate?: number; channels?: number; openSize?: boolean; extra?: boolean } = {}): ArrayBuffer {
  const rate = opts.rate ?? 24000
  const channels = opts.channels ?? 1
  const data = samples * channels * 2
  const extra = opts.extra ? 8 + 4 : 0
  const buf = new ArrayBuffer(44 + extra + data)
  const v = new DataView(buf)
  const put = (at: number, s: string) => { for (let i = 0; i < 4; i++) v.setUint8(at + i, s.charCodeAt(i)) }
  put(0, 'RIFF'); v.setUint32(4, buf.byteLength - 8, true); put(8, 'WAVE')
  put(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true)
  v.setUint32(24, rate, true); v.setUint32(28, rate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true)
  let at = 36
  if (opts.extra) { put(at, 'LIST'); v.setUint32(at + 4, 4, true); put(at + 8, 'INFO'); at += 12 }
  put(at, 'data'); v.setUint32(at + 4, opts.openSize ? 0xffffffff : data, true)
  for (let i = 0; i < samples * channels; i++) v.setInt16(at + 8 + i * 2, fill, true)
  return buf
}

describe('the pieces of a spoken text become one WAV', () => {
  it('joins the sound of every piece in order, with silence between', () => {
    const out = joinWavs([wav(4, 100), wav(2, -7, { extra: true }), wav(3, 5, { openSize: true })], 0.1)
    // 0.1 ms at 24 kHz is two frames of silence between two pieces.
    const v = new DataView(out)
    expect(String.fromCharCode(v.getUint8(36), v.getUint8(37), v.getUint8(38), v.getUint8(39))).toBe('data')
    const samples = Array.from({ length: v.getUint32(40, true) / 2 }, (_, i) => v.getInt16(44 + i * 2, true))
    expect(samples).toEqual([100, 100, 100, 100, 0, 0, -7, -7, 0, 0, 5, 5, 5])
    expect(v.getUint32(4, true)).toBe(out.byteLength - 8)
    expect(wavSeconds(out)).toBeCloseTo(13 / 24000)
  })

  it('refuses what it would glue on as noise', () => {
    expect(() => joinWavs([])).toThrow('no speech')
    expect(() => joinWavs([wav(2, 1), wav(2, 1, { rate: 48000 })])).toThrow('same format')
    expect(() => joinWavs([wav(2, 1), wav(2, 1, { channels: 2 })])).toThrow('same format')
    expect(() => joinWavs([new TextEncoder().encode('<html>not found</html>').buffer as ArrayBuffer])).toThrow('not a WAV')
  })

  it('a minute of 24 kHz speech is sixty seconds', () => {
    expect(wavSeconds(wav(24000 * 60, 0))).toBe(60)
  })
})
