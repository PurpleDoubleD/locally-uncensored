import { useEffect, useState } from 'react'
import { getVoiceLoopRequirements, voiceLabel } from '../../api/voice-loop'
import type { VoiceLoopRequirements } from '../../api/voice-loop'
import { formatBytes } from '../../lib/formatters'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { languageLabel } from '../../lib/read-aloud'
import { cancelReadAloudSetup, startReadAloudSetup, useReadAloudSetupStore } from '../../stores/readAloudSetupStore'
import { useVoiceStore } from '../../stores/voiceStore'

/**
 * Read-aloud in the voice of Voice (3.1.4): which voice, whether it is
 * installed, and the other languages it can read. The voice is chosen in
 * Voice; here is only what read-aloud adds to it.
 */
export function PocketSpeechSetting() {
  const [need, setNeed] = useState<VoiceLoopRequirements | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const setup = useReadAloudSetupStore((s) => s.offer)
  const progress = useReadAloudSetupStore((s) => `${s.message} ${s.bytesTotal > 0 ? `${formatBytes(s.bytesDone)} of ${formatBytes(s.bytesTotal)}` : ''}`)
  const fallbackReason = useVoiceStore((s) => s.ttsFallbackReason)

  useEffect(() => {
    if (setup) return
    let alive = true
    getVoiceLoopRequirements()
      .then((next) => { if (alive) { setNeed(next); setReadError(null) } })
      .catch((error) => { if (alive) setReadError(error instanceof Error ? error.message : String(error)) })
    return () => { alive = false }
  }, [setup])

  if (readError) return <p className={`t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>The voice of Voice needs the desktop app.</p>
  const running = setup && (
    <p className={`t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>
      {progress.trim()}{' '}
      <button onClick={cancelReadAloudSetup} className="underline hover:text-gray-300">Cancel</button>
    </p>
  )
  // Settings opened while a setup runs has not read the requirements yet
  // (they are read when it ends); its progress and Cancel stand all the same
  // (test app, 27.11.2026: the whole block was gone).
  if (!need) return running || null
  if (!need.supported) {
    return <p className={`t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>{need.unsupportedReason} Read-aloud uses Piper or the system voice.</p>
  }

  const install = (offer: Parameters<typeof startReadAloudSetup>[0]) => void startReadAloudSetup(offer, '', () => {})

  return (
    <div className="space-y-1">
      <p className={`t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>
        Reads answers in the voice chosen in Voice ({voiceLabel(need.voice)}), with Kyutai Pocket TTS on this computer.
        {need.installed
          ? ' Installed.'
          : ` Not installed yet: the first Read aloud installs it (about ${formatBytes(need.downloadBytes)}), with a Cancel.`}
        {' '}When it cannot read a text, Piper reads English and the system voice the rest.
      </p>
      {!need.installed && !setup && (
        <button
          onClick={() => install({ kind: 'engine', bytes: need.downloadBytes })}
          className="px-2 py-0.5 rounded border border-white/8 t-micro text-gray-400 hover:text-gray-200 transition-colors"
        >
          Install now
        </button>
      )}
      {need.installed && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 t-micro text-gray-500">
          <span>Languages: English</span>
          {need.languages.map((l) => (
            <span key={l.name} className="inline-flex items-center gap-1">
              <span>· {languageLabel(l.name)}</span>
              {!l.installed && !setup && (
                <button
                  onClick={() => install({ kind: 'language', language: l.name, bytes: l.downloadBytes })}
                  className="underline hover:text-gray-300"
                  title={`${l.license}. ${l.attribution ?? ''}`}
                >
                  install, {formatBytes(l.downloadBytes)}
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {running}
      {fallbackReason && <p className={`t-micro leading-snug ${HINWEIS_TEXT.fehler}`}>{fallbackReason}</p>}
    </div>
  )
}
