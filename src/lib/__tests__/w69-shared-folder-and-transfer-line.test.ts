// W69 (3.1.4): several computers on one model folder, and every download row
// with bar, bytes, speed and time left. Also the Hugging Face link in the
// Models search (Discord, 25.11.2026).
import { describe, it, expect } from 'vitest'
import { etaText, nextSpeed, transferLine } from '../formatters'
import { hfLinkFromText } from '../hf-link'
import { layoutLines, sharedWithLine } from '../storage-folder'
import { isMoving } from '../../types/downloads'
import { asOneDownload } from '../image-part'
import { bundleIsDownloading } from '../bundle-state'
import type { StoragePlan } from '../../api/storage'

const MB = 1024 * 1024

describe('the line under a download bar', () => {
  it('bytes of bytes, speed and time left', () => {
    expect(transferLine({ progress: 100 * MB, total: 400 * MB, speed: 10 * MB })).toBe('100.0 MB / 400.0 MB · 10.0 MB/s · ~30s left')
  })

  it('without a speed yet, only the bytes', () => {
    expect(transferLine({ progress: 0, total: 400 * MB, speed: 0 })).toBe('0 B / 400.0 MB')
  })

  it('waiting for another computer names it first', () => {
    expect(transferLine({ progress: 1 * MB, total: 4 * MB, speed: 1 * MB, status: 'waiting', waitingFor: 'STUDIO' }))
      .toBe('STUDIO is downloading it · 1.0 MB / 4.0 MB · 1.0 MB/s · ~3s left')
  })

  it('no time left when it cannot be known or is done', () => {
    expect(etaText(5, 0, 10)).toBe('')
    expect(etaText(5, 10, 0)).toBe('')
    expect(etaText(10, 10, 5)).toBe('')
    expect(etaText(0, 600 * MB, 1 * MB)).toBe('~10 min left')
  })
})

describe('a speed for a transfer that only reports how far it is (Ollama)', () => {
  it('from two readings, smoothed, and starting over on a new layer', () => {
    let r = nextSpeed(undefined, 0, 0)
    expect(r.speed).toBe(0)
    r = nextSpeed(r, 10 * MB, 1000)
    expect(r.speed).toBe(10 * MB)
    r = nextSpeed(r, 30 * MB, 2000)
    expect(r.speed).toBeCloseTo(10 * MB * 0.7 + 20 * MB * 0.3)
    expect(nextSpeed(r, 1 * MB, 2500).speed).toBe(0)
    // Two lines in the same instant change nothing.
    expect(nextSpeed(r, 31 * MB, 2100)).toBe(r)
  })
})

describe('waiting counts as on its way', () => {
  it('everywhere a row is asked whether it moves', () => {
    expect(isMoving('waiting')).toBe(true)
    expect(isMoving('downloading')).toBe(true)
    expect(isMoving('paused')).toBe(false)
    expect(bundleIsDownloading([{ filename: 'a.safetensors' }], { 'a.safetensors': { status: 'waiting' } })).toBe(true)
    const one = asOneDownload([
      { filename: 'm.gguf', status: 'waiting', progress: 1, total: 4, speed: 1 },
      { filename: 'm.mmproj.gguf', status: 'complete', progress: 2, total: 2, speed: 0 },
    ])
    expect(one?.status).toBe('waiting')
  })
})

describe('a Hugging Face link in the Models search', () => {
  it('the repo page, a file page and a download address', () => {
    expect(hfLinkFromText('https://huggingface.co/bartowski/Qwen-GGUF')).toEqual({ repo: 'bartowski/Qwen-GGUF', file: null })
    expect(hfLinkFromText('huggingface.co/bartowski/Qwen-GGUF/blob/main/Qwen-Q4_K_M.gguf')).toEqual({ repo: 'bartowski/Qwen-GGUF', file: 'Qwen-Q4_K_M.gguf' })
    expect(hfLinkFromText('https://hf.co/u/r/resolve/main/Q4/x-00001-of-00002.gguf?download=true')).toEqual({ repo: 'u/r', file: 'Q4/x-00001-of-00002.gguf' })
    expect(hfLinkFromText('  https://huggingface.co/u/r/  ')).toEqual({ repo: 'u/r', file: null })
  })

  it('a file that is no GGUF opens the repo, not the file', () => {
    expect(hfLinkFromText('https://huggingface.co/u/r/blob/main/README.md')).toEqual({ repo: 'u/r', file: null })
  })

  it('GEGENPROBE: a name, a repo id and other hosts stay a search', () => {
    expect(hfLinkFromText('qwen 3.6')).toBeNull()
    expect(hfLinkFromText('bartowski/Qwen-GGUF')).toBeNull()
    expect(hfLinkFromText('https://civitai.com/models/1')).toBeNull()
    expect(hfLinkFromText('https://huggingface.co.evil.com/u/r')).toBeNull()
    expect(hfLinkFromText('https://huggingface.co/u/../r')).toBeNull()
  })
})

describe('Settings, Storage, shared', () => {
  it('names the other computers, with when they were last seen', () => {
    const now = 1_000_000
    expect(sharedWithLine([], now)).toBeNull()
    expect(sharedWithLine([{ name: 'STUDIO', seen: now - 60 }], now)).toBe('Also used by STUDIO (today).')
    expect(sharedWithLine([{ name: 'A', seen: now - 86400 }, { name: 'B', seen: now - 5 * 86400 }, { name: 'C', seen: now }], now))
      .toBe('Also used by A (yesterday), B (5 days ago) and C (today).')
  })

  it('a shared plan says the Python stays here', () => {
    const plan = { modelsDir: 'S:\\LU\\Models', galleryDir: null, runtimeDir: 'S:\\LU\\Runtime', shared: true } as unknown as StoragePlan
    expect(layoutLines(plan)).toEqual(['Models: S:\\LU\\Models', 'Voice engine and Python: stay on this computer'])
    expect(layoutLines({ ...plan, shared: false })[1]).toBe('Voice engine and Python: S:\\LU\\Runtime')
  })
})
