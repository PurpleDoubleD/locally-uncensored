import { formatBytes } from './formatters'

/**
 * A84 (3.1.4): a download that continues what an earlier one left says so,
 * with what was there already, and a line that dropped says that LU goes on
 * by itself. The bar, the bytes, the speed and the time left stay as they
 * are; this is the one line under them.
 */

export interface ResumeRow {
  status: string
  progress: number
  resumedFrom?: number
  reconnecting?: boolean
}

/** The line for one download row, or for the files of one bundle. */
export function resumeLine(rows: readonly ResumeRow[]): string | null {
  const dropped = rows.find((r) => r.reconnecting && r.status !== 'paused' && r.status !== 'complete')
  if (dropped) return `Connection lost. Resuming at ${formatBytes(dropped.progress)} on its own.`
  const open = rows.filter((r) => r.status !== 'complete' && r.status !== 'error' && r.status !== 'paused')
  const here = open.reduce((sum, r) => sum + (r.resumedFrom ?? 0), 0)
  return here > 0 ? `Resuming: ${formatBytes(here)} were already here.` : null
}

/** The same line for an install slot (MLX image, video, music, training). */
export function installResumeLine(status: string, resumedBytes: number | undefined): string | null {
  return status === 'installing' && (resumedBytes ?? 0) > 0 ? `Resuming: ${formatBytes(resumedBytes ?? 0)} were already here.` : null
}
