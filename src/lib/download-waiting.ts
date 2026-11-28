/**
 * W69, the line under a download that waits for another writer of the same
 * file in a shared model folder.
 *
 * 3.1.4 (report 314, 6e): after a crash the restarted app waited two minutes
 * on its own dead lock and said meanwhile "PURPLE is downloading this", PURPLE
 * being the computer it ran on. The app now takes its own dead lock over at
 * once, so that row is gone. What still waits gets a line that is true:
 * another LU on this computer is named as such, never as another computer,
 * and a computer that stopped writing is not said to be downloading; the line
 * says when LU continues the part itself.
 */
import type { DownloadProgress } from '../types/downloads'

export type WaitRow = Pick<DownloadProgress, 'status' | 'waitingFor' | 'waitingHere' | 'takeoverIn'>

export const ANOTHER_LU_HERE = 'Another LU on this computer'

function writerOf(row: WaitRow): string {
  return row.waitingHere ? ANOTHER_LU_HERE : (row.waitingFor || 'another computer')
}

function sentenceStart(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function names(list: string[]): string {
  return sentenceStart(list.join(' and '))
}

function seconds(n: number): string {
  if (n < 60) return `${Math.max(1, Math.round(n))} s`
  const m = Math.floor(n / 60)
  const s = Math.round(n % 60)
  return s ? `${m} min ${s} s` : `${m} min`
}

export function waitingLine(rows: readonly WaitRow[]): string | null {
  const waiting = rows.filter(r => r.status === 'waiting')
  if (waiting.length === 0) return null
  const writing = Array.from(new Set(waiting.filter(r => r.takeoverIn == null).map(writerOf)))
  const quiet = waiting.filter(r => r.takeoverIn != null)
  const parts: string[] = []
  if (writing.length > 0) {
    parts.push(`${names(writing)} ${writing.length === 1 ? 'is' : 'are'} downloading this into the shared model folder. LU uses the file when it is there and downloads nothing twice.`)
  }
  if (quiet.length > 0) {
    const who = Array.from(new Set(quiet.map(writerOf)))
    const soonest = Math.min(...quiet.map(r => r.takeoverIn as number))
    parts.push(`${names(who)} stopped writing this file. LU continues the download itself ${soonest > 0 ? `in ${seconds(soonest)}` : 'now'} unless ${who.length === 1 ? 'it goes' : 'they go'} on.`)
  }
  return parts.join(' ')
}

/** The start of a waiting tile's transfer line: who writes the file, or that
 *  the writer stopped and when LU goes on itself. */
export function waiterLead(row: Omit<WaitRow, 'status'>): string {
  const who = row.waitingHere ? ANOTHER_LU_HERE : (row.waitingFor || 'Another computer')
  if (row.takeoverIn == null) return `${sentenceStart(who)} is downloading it`
  return `${sentenceStart(who)} stopped writing, LU continues ${row.takeoverIn > 0 ? `in ${seconds(row.takeoverIn)}` : 'now'}`
}
