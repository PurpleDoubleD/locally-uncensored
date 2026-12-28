import { useEffect, useRef, useState } from 'react'
import { useVoiceStore } from '../../stores/voiceStore'
import { startMicTest, type MicTest } from '../../api/mic-test'
import { classifyMicError } from '../../api/voice-media'
import { thresholdLevel, type VoiceTalkMode } from '../../lib/voice/mic-gate'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { InlineToggle } from './InlineToggle'
import { SliderControl } from './SliderControl'
import { SettingRow } from './SettingRow'

/** The level of the microphone while it is tested. */
function useMicTest() {
  const [testing, setTesting] = useState(false)
  const [level, setLevel] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const test = useRef<MicTest | null>(null)
  // A test whose microphone is still opening (the permission prompt may be
  // up). A click or leaving the page meanwhile marks it called off, and it
  // closes the moment it opens: never a second test, never a microphone that
  // opens behind another view.
  const opening = useRef<{ off: boolean } | null>(null)
  useEffect(() => () => {
    if (opening.current) opening.current.off = true
    test.current?.stop()
  }, [])

  const toggleTest = async () => {
    if (opening.current) { opening.current.off = true; setTesting(false); return }
    if (test.current) { test.current.stop(); return }
    const attempt = { off: false }
    opening.current = attempt
    setError(null)
    setTesting(true)
    try {
      const started = await startMicTest(setLevel, () => { test.current = null; setTesting(false) })
      if (attempt.off) { started.stop(); return }
      test.current = started
    } catch (e) {
      if (attempt.off) return
      setTesting(false)
      setError(classifyMicError(e).message)
    } finally {
      if (opening.current === attempt) opening.current = null
    }
  }

  return { testing, level, error, toggleTest }
}

/** The bar with the button beside it; with a threshold, its line in the bar. */
function MicMeter({ mic, threshold }: { mic: ReturnType<typeof useMicTest>; threshold: number }) {
  const { testing, level, error, toggleTest } = mic
  const line = thresholdLevel(threshold)
  const over = threshold > 0 && level >= line
  return (
    <>
      <div className="flex items-center gap-3">
        <div
          className="relative flex-1 h-1.5 rounded-full bg-gray-200 dark:bg-white/10 overflow-hidden"
          role="meter"
          aria-label="Microphone level"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(level * 100)}
          data-testid="voice-mic-meter"
        >
          <div
            className={`absolute inset-y-0 left-0 rounded-full transition-[width] duration-75 ${over || threshold === 0 ? 'bg-green-500' : 'bg-gray-400 dark:bg-gray-500'}`}
            style={{ width: `${Math.round(level * 100)}%` }}
          />
          {threshold > 0 && (
            <div
              className="absolute inset-y-0 w-px bg-gray-700 dark:bg-gray-200"
              style={{ left: `${line * 100}%` }}
              data-testid="voice-mic-threshold-line"
            />
          )}
        </div>
        <button type="button" data-testid="voice-mic-test" onClick={() => void toggleTest()} aria-pressed={testing} className="set-btn">
          {testing ? 'Stop test' : 'Test microphone'}
        </button>
      </div>
      {error && <p role="alert" className={`t-micro pt-1 ${HINWEIS_TEXT.fehler}`}>{error}</p>}
    </>
  )
}

/** Speak and watch the bar: the check on the dictation page. */
export function MicrophoneTest() {
  const mic = useMicTest()
  return (
    <SettingRow
      label="Microphone test"
      hint={mic.testing ? 'Speak normally. Everything the bar shows is heard.' : 'Nothing is recorded or kept.'}
      below={<MicMeter mic={mic} threshold={0} />}
    />
  )
}

/**
 * How a Voice session listens (W52, 3.1.4): hands-free or push to talk, a
 * threshold for background noise, and echo protection for loud speakers.
 * Each one takes effect with the next session (lib/voice/mic-gate.ts).
 */
export function VoiceCallSettings() {
  const talkMode = useVoiceStore((s) => s.loopTalkMode)
  const threshold = useVoiceStore((s) => s.loopMicThreshold)
  const echoGuard = useVoiceStore((s) => s.loopEchoGuard)
  const update = useVoiceStore((s) => s.updateVoiceSettings)
  const mic = useMicTest()

  return (
    <div data-testid="voice-mic-settings">
      <SettingRow
        label="How you talk"
        htmlFor="voice-talk-mode"
        hint={talkMode === 'push-to-talk'
          ? 'Voice hears you only while you hold Space or the microphone button. Letting go ends your turn.'
          : 'Voice listens all the time and answers when you pause.'}
      >
        <select id="voice-talk-mode" data-testid="voice-talk-mode" value={talkMode} onChange={(e) => update({ loopTalkMode: e.target.value as VoiceTalkMode })} className="set-field">
          <option value="hands-free">Hands-free</option>
          <option value="push-to-talk">Push to talk</option>
        </select>
      </SettingRow>
      <SliderControl
        label="Microphone threshold"
        hint={mic.testing
          ? threshold === 0
            ? 'Speak normally. Everything the bar shows is heard.'
            : 'Speak normally. Green is heard, grey stays under the line and is not.'
          : 'Raise it when Voice reacts to background noise. Sound under the line is not heard. Test it with the microphone.'}
        value={threshold}
        min={0}
        max={100}
        step={5}
        display={threshold === 0 ? 'Off' : String(threshold)}
        onChange={(v) => update({ loopMicThreshold: Math.round(v) })}
      />
      <div className="set-block"><MicMeter mic={mic} threshold={threshold} /></div>
      <InlineToggle
        label="Don't listen while it speaks"
        enabled={echoGuard}
        onChange={() => update({ loopEchoGuard: !echoGuard })}
        hint="For speakers, when Voice hears its own answer. You can't speak over the answer then."
      />
    </div>
  )
}
