// Join the WAV pieces of the voice loop into one file. POST /speak takes a
// piece of at most 1200 characters (MAX_SPEAK_CHARS in server.py), so a
// longer text is spoken piece by piece (lib/read-aloud speechPieces) and the
// pieces become one track here. Every piece of one run comes from the same
// model and has the same format; a piece that does not is refused rather than
// glued on as noise.

export interface WavFormat {
  audioFormat: number
  channels: number
  sampleRate: number
  bitsPerSample: number
}

interface WavParts {
  format: WavFormat
  /** The `fmt ` chunk as it stands, without its header. */
  fmt: Uint8Array
  data: Uint8Array
}

function readWav(buf: ArrayBuffer): WavParts {
  const view = new DataView(buf)
  const tag = (at: number) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3))
  if (buf.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('A piece of speech is not a WAV file.')
  let fmt: Uint8Array | null = null
  let data: Uint8Array | null = null
  let at = 12
  while (at + 8 <= buf.byteLength) {
    const id = tag(at)
    const size = view.getUint32(at + 4, true)
    const body = at + 8
    // A writer that streams may leave the data size open (0 or 0xFFFFFFFF):
    // the data then runs to the end of the file.
    const end = id === 'data' && (size === 0 || size === 0xffffffff || body + size > buf.byteLength) ? buf.byteLength : body + size
    if (id === 'fmt ') fmt = new Uint8Array(buf, body, Math.min(size, buf.byteLength - body))
    if (id === 'data') data = new Uint8Array(buf, body, end - body)
    at = end + ((end - body) % 2)
  }
  if (!fmt || fmt.byteLength < 16 || !data) throw new Error('A piece of speech has no sound in it.')
  const f = new DataView(fmt.buffer, fmt.byteOffset, fmt.byteLength)
  return {
    format: { audioFormat: f.getUint16(0, true), channels: f.getUint16(2, true), sampleRate: f.getUint32(4, true), bitsPerSample: f.getUint16(14, true) },
    fmt,
    data,
  }
}

/** The pieces as one WAV, with `gapMs` of silence between two pieces. */
export function joinWavs(pieces: ArrayBuffer[], gapMs = 0): ArrayBuffer {
  if (pieces.length === 0) throw new Error('There is no speech to join.')
  const parts = pieces.map(readWav)
  const first = parts[0].format
  for (const p of parts) {
    const f = p.format
    if (f.audioFormat !== first.audioFormat || f.channels !== first.channels || f.sampleRate !== first.sampleRate || f.bitsPerSample !== first.bitsPerSample) {
      throw new Error('The pieces of speech do not have the same format.')
    }
  }
  const frame = first.channels * (first.bitsPerSample / 8)
  const gap = Math.round((first.sampleRate * gapMs) / 1000) * frame
  const dataBytes = parts.reduce((n, p) => n + p.data.byteLength, 0) + gap * (parts.length - 1)
  const fmt = parts[0].fmt
  const out = new ArrayBuffer(12 + 8 + fmt.byteLength + (fmt.byteLength % 2) + 8 + dataBytes)
  const view = new DataView(out)
  const bytes = new Uint8Array(out)
  const put = (at: number, s: string) => { for (let i = 0; i < 4; i++) view.setUint8(at + i, s.charCodeAt(i)) }
  put(0, 'RIFF')
  view.setUint32(4, out.byteLength - 8, true)
  put(8, 'WAVE')
  put(12, 'fmt ')
  view.setUint32(16, fmt.byteLength, true)
  bytes.set(fmt, 20)
  let at = 20 + fmt.byteLength + (fmt.byteLength % 2)
  put(at, 'data')
  view.setUint32(at + 4, dataBytes, true)
  at += 8
  parts.forEach((p, i) => {
    if (i > 0) at += gap // the buffer is zeros: silence in PCM and in float
    bytes.set(p.data, at)
    at += p.data.byteLength
  })
  return out
}

/** How long a WAV plays, in seconds. */
export function wavSeconds(buf: ArrayBuffer): number {
  const { format, data } = readWav(buf)
  const frame = format.channels * (format.bitsPerSample / 8)
  return frame > 0 && format.sampleRate > 0 ? data.byteLength / frame / format.sampleRate : 0
}
