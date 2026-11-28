/**
 * 3.1.4, report 314 6e: after a crash the restarted app said for two minutes
 * "PURPLE is downloading this into the shared model folder", PURPLE being the
 * computer it ran on. Rust now takes its own dead lock over at once
 * (shared_folder.rs, download.rs tests). What still waits says the truth:
 * another LU on this computer by that name, never as another computer, and a
 * computer that stopped writing with the time LU continues itself.
 *
 * Lauf: node_modules/.bin/vitest run src/lib/__tests__/w69-eigene-sperre-text.test.ts
 */
import { describe, it, expect } from 'vitest'
import { waitingLine, waiterLead, ANOTHER_LU_HERE } from '../download-waiting'
import { transferLine } from '../formatters'

const MB = 1_048_576

describe('the waiting line under a download', () => {
  it('nothing waits: no line', () => {
    expect(waitingLine([{ status: 'downloading' }])).toBeNull()
  })

  it('another computer that writes: as before', () => {
    expect(waitingLine([{ status: 'waiting', waitingFor: 'STUDIO' }]))
      .toBe('STUDIO is downloading this into the shared model folder. LU uses the file when it is there and downloads nothing twice.')
  })

  it('a second LU on this computer is never called this computer by name or another computer', () => {
    const line = waitingLine([{ status: 'waiting', waitingFor: 'PURPLE', waitingHere: true }])!
    expect(line.startsWith(`${ANOTHER_LU_HERE} is downloading this`)).toBe(true)
    expect(line).not.toContain('PURPLE')
    expect(line).not.toMatch(/another computer/i)
  })

  it('a computer that stopped writing is not said to be downloading, and the line says when LU goes on', () => {
    const line = waitingLine([{ status: 'waiting', waitingFor: 'STUDIO', takeoverIn: 70 }])!
    expect(line).toBe('STUDIO stopped writing this file. LU continues the download itself in 1 min 10 s unless it goes on.')
    expect(line).not.toContain('is downloading')
    expect(waitingLine([{ status: 'waiting', waitingFor: 'STUDIO', takeoverIn: 0 }])).toContain('continues the download itself now')
  })

  it('a bundle with both says both', () => {
    const line = waitingLine([
      { status: 'waiting', waitingFor: 'STUDIO' },
      { status: 'waiting', waitingFor: 'LAPTOP', takeoverIn: 30 },
      { status: 'downloading' },
    ])!
    expect(line).toContain('STUDIO is downloading this')
    expect(line).toContain('LAPTOP stopped writing this file. LU continues the download itself in 30 s')
  })
})

describe('the transfer line on a waiting tile', () => {
  it('another LU here, another computer, a quiet one', () => {
    const base = { progress: 1 * MB, total: 4 * MB, speed: 1 * MB, status: 'waiting' }
    expect(transferLine({ ...base, waitingFor: 'PURPLE', waitingHere: true })).toBe('Another LU on this computer is downloading it · 1.0 MB / 4.0 MB · 1.0 MB/s · ~3s left')
    expect(transferLine({ ...base, waitingFor: 'STUDIO' })).toBe('STUDIO is downloading it · 1.0 MB / 4.0 MB · 1.0 MB/s · ~3s left')
    expect(waiterLead({ waitingFor: 'STUDIO', takeoverIn: 45 })).toBe('STUDIO stopped writing, LU continues in 45 s')
  })
})
