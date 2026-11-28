/**
 * Die Fortschrittsmeldung des Rust-Downloaders, so wie sie über
 * `get_download_progress` hereinkommt.
 *
 * Audit W-T2: Die Form stand in api/discover.ts. lib/bundle-install.ts braucht
 * nur diesen Typ von dort — und discover.ts holt sich umgekehrt
 * `waitForModelsVisible` aus bundle-install.ts. Das war ein Zyklus, den
 * discover.ts mit einem `await import()` mitten in der Funktion umgangen hat
 * ("bundle-install.ts points back at this module").
 *
 * Der Typ beschreibt Daten, keine Zuständigkeit, also wohnt er hier — in einem
 * Modul, das selbst nichts importiert. discover.ts re-exportiert ihn, damit
 * kein Aufrufer seinen Importpfad ändern muss, und darf bundle-install.ts
 * seither ganz normal statisch importieren.
 */

export interface DownloadProgress {
  progress: number
  total: number
  speed: number
  filename: string
  /** `waiting` (W69): another computer is writing this file into a shared
   *  model folder; this app shows its progress and uses the file after. */
  status: 'connecting' | 'downloading' | 'waiting' | 'pausing' | 'paused' | 'complete' | 'error'
  error?: string
  /** W69: the name of the computer that writes the file, while `waiting`. */
  waitingFor?: string
  /** W69, 3.1.4: the writer is another LU on this computer, not another computer. */
  waitingHere?: boolean
  /** W69, 3.1.4: the writer stopped refreshing its lock; LU continues the part
   *  itself in this many seconds unless it writes again. */
  takeoverIn?: number
  /** A84: the bytes an earlier, stopped transfer left and this one continues. */
  resumedFrom?: number
  /** A84: the line dropped, LU tries again by itself from the part. */
  reconnecting?: boolean
}

/** The file is on its way: being fetched, connecting, or being fetched by
 *  another computer into a shared folder. One question, asked in one place. */
export function isMoving(status: string | undefined): boolean {
  return status === 'downloading' || status === 'connecting' || status === 'waiting'
}
