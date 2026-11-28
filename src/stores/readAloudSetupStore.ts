// The download read-aloud starts when the voice of Voice is not installed
// yet (3.1.4). The first Read aloud click starts the same setup as Voice (or
// one language of it, for an answer in German, Spanish, Portuguese or
// Italian), and the answer's button shows what is fetched, how far it is and
// a Cancel. Never a dialog and never a download nobody sees.
//
// When it is done the answer is read in the voice of Voice. Cancelled or
// failed, the answer is read by the next voice (Piper, then the system voice)
// and this run of the app does not start that download again by itself;
// Settings, Voice installs it at any time.

import { create } from 'zustand'
import {
  cancelVoiceLoopInstall,
  getVoiceLoopInstallStatus,
  installVoiceLoop,
  installVoiceLoopLanguage,
  voiceLoopInstallSettled,
} from '../api/voice-loop'
import type { PocketOffer } from '../api/pocket-speech'
import { detailOf } from '../lib/error-text'

export interface ReadAloudSetupState {
  /** The download that runs, and the answer it runs for. Null: none. */
  offer: (PocketOffer & { text: string }) | null
  /** The setup's own headline of the current step. */
  message: string
  bytesDone: number
  bytesTotal: number
  /** Why the last download did not finish, shown at its answer until the next read. */
  error: string | null
  errorText: string | null
  /** Downloads this run does not start again by itself: "engine" or a language name. */
  declined: string[]
}

const IDLE = { offer: null, message: '', bytesDone: 0, bytesTotal: 0 }

export const useReadAloudSetupStore = create<ReadAloudSetupState>()(() => ({
  ...IDLE,
  error: null,
  errorText: null,
  declined: [],
}))

function key(offer: PocketOffer): string {
  return offer.kind === 'engine' ? 'engine' : offer.language
}

/** Whether this download was cancelled or failed before in this run of the app. */
export function offerDeclined(offer: PocketOffer): boolean {
  return useReadAloudSetupStore.getState().declined.includes(key(offer))
}

export function readAloudSetupRunning(): boolean {
  return useReadAloudSetupStore.getState().offer !== null
}

const POLL_MS = 1000

type Sleep = (ms: number) => Promise<void>
const wait: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Follow the setup job until it ends, mirroring its progress into the store. */
export async function followInstall(sleep: Sleep = wait): Promise<{ end: 'complete' | 'cancelled' | 'error'; error: string | null }> {
  for (;;) {
    const status = await getVoiceLoopInstallStatus().catch(() => null)
    if (status) {
      useReadAloudSetupStore.setState({ message: status.message, bytesDone: status.bytesDone, bytesTotal: status.bytesTotal })
      if (voiceLoopInstallSettled(status)) {
        const end = status.status as 'complete' | 'cancelled' | 'error'
        return { end, error: end === 'error' ? status.error || status.message : null }
      }
    }
    await sleep(POLL_MS)
  }
}

/**
 * Start the download `offer` names for the answer `text`, and read the
 * answer with `speak` once it is over: in the voice of Voice when it
 * finished, otherwise with the next voice. One download at a time; a second
 * click while one runs changes nothing.
 */
export async function startReadAloudSetup(offer: PocketOffer, text: string, speak: (text: string) => void, sleep: Sleep = wait): Promise<void> {
  if (readAloudSetupRunning()) return
  useReadAloudSetupStore.setState({
    offer: { ...offer, text },
    message: offer.kind === 'engine' ? 'Installing the voice of Voice.' : 'Installing the language.',
    bytesDone: 0,
    bytesTotal: offer.bytes,
    error: null,
    errorText: null,
  })
  let outcome: { end: 'complete' | 'cancelled' | 'error'; error: string | null }
  try {
    if (offer.kind === 'engine') await installVoiceLoop()
    else await installVoiceLoopLanguage(offer.language)
    outcome = await followInstall(sleep)
  } catch (error) {
    outcome = { end: 'error', error: detailOf(error) || 'The download could not start.' }
  }
  const { declined } = useReadAloudSetupStore.getState()
  useReadAloudSetupStore.setState({
    ...IDLE,
    ...(outcome.end === 'complete' ? {} : { declined: [...declined, key(offer)] }),
    ...(outcome.end === 'error' ? { error: outcome.error, errorText: text } : {}),
  })
  speak(text)
}

/** Cancel the running download. What is finished stays; a later install continues. */
export function cancelReadAloudSetup(): void {
  void cancelVoiceLoopInstall().catch(() => {})
}
