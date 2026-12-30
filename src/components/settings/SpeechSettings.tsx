import { useCallback, useEffect, useReducer, useState } from 'react'
import { Check, Download, Loader2, X } from 'lucide-react'
import { withInstallerOutput } from '../../lib/error-text'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { backendCall, getOllamaBase, isTauri } from '../../api/backend'
import { useSettingsStore } from '../../stores/settingsStore'
import { useVoiceStore } from '../../stores/voiceStore'
import { checkWhisperAvailable, checkTtsAvailable, downloadPiperVoice, listInstalledPiperVoices, ollamaSpeechUrls, OLLAMA_SPEECH_MODEL } from '../../api/voice'
import { InlineToggle } from './InlineToggle'
import { MicrophoneSetting } from './MicrophoneSetting'
import { MicrophoneTest } from './VoiceMicSettings'
import { SettingRow, SettingsSubhead } from './SettingRow'
import { ParakeetSetting } from './ParakeetSetting'
import { PocketSpeechSetting } from './PocketSpeechSetting'
import { initialProbe, makeProbeReducer, needsInstall } from './probe-install'

/**
 * The voice pages of the settings (3.1.9): dictation and read aloud, each its
 * own component on its own page, with the installers they need.
 *
 * One choice stands at the top of each, "Dictation runs on" and "Read aloud
 * with", and only the options of the chosen engine follow. Until 3.1.8 the
 * rows of all eight engines stood in one list.
 *
 * The probes write `sttAvailable` / `ttsAvailable` into the voice store, so
 * the microphone and the speaker button wake up right after an install. They
 * run when the page is there, not when the settings open (AS-09).
 */

interface WhisperProbe { available: boolean; backend: string | null; error?: string }
interface TtsProbe { available: boolean }

const whisperReducer = makeProbeReducer<WhisperProbe>()
const ttsReducer = makeProbeReducer<TtsProbe>()

// MiniMax Speech-02 system voices for the hosted cloud TTS. The server route
// (/api/voice/tts) forwards the id verbatim as voice_id and only validates the
// character set; default is Wise_Woman.
const CLOUD_TTS_VOICES: { id: string; label: string }[] = [
  { id: 'Wise_Woman', label: 'Wise Woman, default' },
  { id: 'Calm_Woman', label: 'Calm Woman' },
  { id: 'Lively_Girl', label: 'Lively Girl' },
  { id: 'Lovely_Girl', label: 'Lovely Girl' },
  { id: 'Sweet_Girl_2', label: 'Sweet Girl' },
  { id: 'Friendly_Person', label: 'Friendly Person' },
  { id: 'Deep_Voice_Man', label: 'Deep Voice Man' },
  { id: 'Casual_Guy', label: 'Casual Guy' },
  { id: 'Patient_Man', label: 'Patient Man' },
  { id: 'Determined_Man', label: 'Determined Man' },
  { id: 'Elegant_Man', label: 'Elegant Man' },
  { id: 'Young_Knight', label: 'Young Knight' },
]

// Curated local neural (Piper) voices the user can pick. Selecting one not yet
// on disk downloads it (~63 MB). Ids match rhasspy/piper-voices.
const PIPER_VOICES: { id: string; label: string }[] = [
  { id: 'en_US-lessac-medium', label: 'Lessac, US, neutral' },
  { id: 'en_US-amy-medium', label: 'Amy, US, female' },
  { id: 'en_US-ryan-high', label: 'Ryan, US, male (high)' },
  { id: 'en_US-hfc_female-medium', label: 'HFC, US, female' },
  { id: 'en_GB-alba-medium', label: 'Alba, UK, female' },
  { id: 'en_GB-northern_english_male-medium', label: 'Northern, UK, male' },
]

/** Installed, not installed with the button, or running: one line for each engine. */
function EngineStatus({ name, detail, state, onInstall, installTitle }: {
  name: string
  detail: string
  state: { loading: boolean; installing: boolean; installError: string | null; probe: { available: boolean } | null }
  onInstall: (() => void) | null
  installTitle: string
}) {
  const ready = !!state.probe?.available
  return (
    <SettingRow
      label={name}
      icon={state.loading
        ? <Loader2 size={12} className="animate-spin text-gray-500" />
        : ready ? <Check size={12} className="text-green-500" /> : <X size={12} className="text-red-500" />}
      hint={<>
        <p>{state.loading ? 'Checking.' : ready ? `Installed. ${detail}` : detail}</p>
        {state.installError && <p className={HINWEIS_TEXT.fehler} role="alert">{state.installError}</p>}
      </>}
    >
      {onInstall && (
        <button type="button" onClick={onInstall} disabled={state.installing} title={installTitle} className="set-btn">
          {state.installing ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
          {state.installing ? 'Installing…' : 'Download & Install'}
        </button>
      )}
    </SettingRow>
  )
}

type SttMode = ReturnType<typeof useVoiceStore.getState>['sttMode']
type TtsMode = ReturnType<typeof useVoiceStore.getState>['ttsMode']

export function DictationSettings() {
  const cloud = useSettingsStore((s) => s.settings.appMode) === 'cloud'
  return (<>
    {cloud && (
      <p className="t-micro text-gray-500 pb-2" data-testid="cloud-voice-note">
        Cloud mode: dictation runs on lu-labs.ai (hosted Whisper speech-to-text) and is metered against your credits. No local installs needed.
      </p>
    )}
    {/* Voice is not offered in cloud mode, so the choice covers dictation only. */}
    <MicrophoneSetting coversVoice={!cloud} />
    {!cloud && <MicrophoneTest />}
    {!cloud && <DictationEngine />}
  </>)
}

function DictationEngine() {
  const voiceSettings = useVoiceStore()
  const [whisper, whisperDo] = useReducer(whisperReducer, initialProbe<WhisperProbe>())
  // Pinned with useCallback on purpose: the mount effect lists it, and
  // `useVoiceStore()` changes with every write, the probe's own included.
  const setSttAvailable = useVoiceStore((s) => s.setSttAvailable)

  const refreshWhisper = useCallback(() => {
    whisperDo({ type: 'probing' })
    return checkWhisperAvailable()
      .then((s) => {
        whisperDo({ type: 'probed', probe: s })
        // Drive the mic button's availability from the same probe so it lights
        // up immediately after the in-app install — no restart needed.
        setSttAvailable(!!s.available)
      })
      .catch(() => whisperDo({ type: 'probeFailed' }))
  }, [setSttAvailable])

  useEffect(() => { void refreshWhisper() }, [refreshWhisper])

  // §24.9 — kick off the faster-whisper install, poll its status, then
  // re-check availability so the badge flips ✗ → ✓ without a restart.
  const handleInstallWhisper = async () => {
    if (whisper.installing) return
    whisperDo({ type: 'installStart' })
    try {
      await backendCall('install_whisper')
      // Poll install status until it leaves "installing" (cap ~10 min — a
      // model download on a slow link can be lengthy; pip itself is quick).
      const start = Date.now()
      // Endlosschleife mit Ausstiegen im Rumpf (complete / error / 10-min-Kappe).
      // Hier stand eine Unterdrueckung von `no-constant-condition`. Die Regel
      // laeuft in diesem Baum mit `checkLoops: 'allExceptWhileTrue'` und hat
      // genau diese Form nie beanstandet — die Zeile unterdrueckte nichts.
      while (true) {
        await new Promise((r) => setTimeout(r, 2000))
        let s: { status?: string; error?: string } = {}
        try {
          s = await backendCall<{ status?: string; error?: string }>('install_whisper_status')
        } catch { /* transient — keep polling */ }
        if (s.status === 'complete') break
        if (s.status === 'error') {
          whisperDo({ type: 'installFailed', error: withInstallerOutput('Installing speech to text did not finish.', s.error) })
          break
        }
        if (Date.now() - start > 600_000) {
          whisperDo({ type: 'installFailed', error: 'Install is taking unusually long, check the logs / try again.' })
          break
        }
      }
    } catch (e) {
      whisperDo({ type: 'installFailed', error: e instanceof Error ? e.message : String(e) })
    } finally {
      whisperDo({ type: 'installDone' })
      await refreshWhisper()
    }
  }

  const pick = (m: SttMode) => {
    // Leaving Parakeet frees the memory its server holds (#233).
    if (voiceSettings.sttMode === 'parakeet' && m !== 'parakeet') void backendCall('parakeet_stop').catch(() => {})
    voiceSettings.updateVoiceSettings({ sttMode: m })
  }

  return (<>
    <SettingRow label="Dictation runs on" htmlFor="stt-engine" hint="On this computer, no cloud. An engine is installed once.">
      <select id="stt-engine" data-testid="stt-engine" value={voiceSettings.sttMode} onChange={(e) => pick(e.target.value as SttMode)} className="set-field">
        <option value="whisper">faster-whisper</option>
        {isTauri() && <option value="parakeet">Parakeet</option>}
        <option value="external">External HTTP</option>
        <option value="engine">LU Engine</option>
      </select>
    </SettingRow>
    {voiceSettings.sttMode === 'whisper' && (
      <EngineStatus
        name="faster-whisper"
        detail={whisper.probe?.available ? 'Speech to text for the microphone.' : "Required for the microphone. Installs faster-whisper into LU's Python; first run also downloads a small model."}
        state={whisper}
        onInstall={needsInstall(whisper) ? () => void handleInstallWhisper() : null}
        installTitle="Download + install faster-whisper so the microphone works"
      />
    )}
    {voiceSettings.sttMode === 'parakeet' && <div className="set-block"><ParakeetSetting /></div>}
    {voiceSettings.sttMode === 'engine' && <EngineSpeechNote what="hears" />}
    {/* N1: dictation through an OpenAI-compatible transcription endpoint,
        e.g. Ollama serving Liquid AI LFM3 Audio, instead of faster-whisper. */}
    {voiceSettings.sttMode === 'external' && (<>
      <SettingInput label="Speech-to-text address" value={voiceSettings.externalSttUrl} onChange={(v) => voiceSettings.updateVoiceSettings({ externalSttUrl: v })} placeholder="http://localhost:11434/v1/audio/transcriptions" />
      <SettingInput label="Speech-to-text model" value={voiceSettings.externalSttModel} onChange={(v) => voiceSettings.updateVoiceSettings({ externalSttModel: v })} placeholder="model (e.g. lfm3-audio:2b)" />
      <OllamaSpeechPreset
        hint="Any OpenAI-compatible speech-to-text endpoint works. With Ollama 0.40.13 or newer, LFM3 Audio (lfm3-audio:2b, 1.6 GB) transcribes the microphone; get it in Models first. Stays on your machine when the endpoint is local."
        onUse={() => voiceSettings.updateVoiceSettings({ externalSttUrl: ollamaSpeechUrls(getOllamaBase()).stt, externalSttModel: OLLAMA_SPEECH_MODEL })}
      />
    </>)}
  </>)
}

export function ReadAloudSettings() {
  const cloud = useSettingsStore((s) => s.settings.appMode) === 'cloud'
  const voiceSettings = useVoiceStore()
  return (<>
    {cloud && (
      <p className="t-micro text-gray-500 pb-2">
        Cloud mode: read aloud runs on lu-labs.ai (hosted MiniMax text-to-speech) and is metered against your credits. No local installs needed.
      </p>
    )}
    <InlineToggle
      label="Enable read-aloud"
      hint="Shows a speaker button under every answer."
      enabled={voiceSettings.ttsEnabled}
      onChange={() => voiceSettings.updateVoiceSettings({ ttsEnabled: !voiceSettings.ttsEnabled })}
    />
    {/* Auto-read is a SEPARATE opt-in (default OFF). The toggle above only
        surfaces the per-message Speaker button; this one also reads each
        finished response aloud (#77, the old single toggle was
        labelled "Read responses aloud" but never auto-read). */}
    {voiceSettings.ttsEnabled && (
      <InlineToggle
        label="Auto-read new responses"
        hint="Reads each finished answer aloud by itself."
        enabled={voiceSettings.autoReadAloud}
        onChange={() => voiceSettings.updateVoiceSettings({ autoReadAloud: !voiceSettings.autoReadAloud })}
      />
    )}
    {cloud ? (
      <SettingRow label="Voice" htmlFor="cloud-tts-voice">
        <select id="cloud-tts-voice" value={voiceSettings.cloudTtsVoice} onChange={(e) => voiceSettings.updateVoiceSettings({ cloudTtsVoice: e.target.value })} className="set-field">
          {CLOUD_TTS_VOICES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
        </select>
      </SettingRow>
    ) : <ReadAloudEngine />}
  </>)
}

function ReadAloudEngine() {
  const voiceSettings = useVoiceStore()
  const mode = voiceSettings.ttsMode
  // The voice of Voice needs the desktop app; the browser build reads with Piper.
  const pocket = mode === 'pocket' && isTauri()
  const setMode = (m: TtsMode) => voiceSettings.updateVoiceSettings({ ttsMode: m })
  const fallback = voiceSettings.ttsFallbackReason

  return (<>
    <SettingRow label="Read aloud with" htmlFor="tts-engine" hint="On this computer, no cloud.">
      <select id="tts-engine" data-testid="tts-engine" value={mode} onChange={(e) => setMode(e.target.value as TtsMode)} className="set-field">
        {isTauri() && <option value="pocket">Voice (natural)</option>}
        <option value="piper">Piper neural</option>
        {/* GitHub #58: an OpenAI-compatible HTTP endpoint like Kokoro-FastAPI. */}
        <option value="external">External HTTP</option>
        <option value="engine">LU Engine</option>
      </select>
    </SettingRow>
    {pocket && <div className="set-block"><PocketSpeechSetting /></div>}
    {mode === 'engine' && <EngineSpeechNote what="speaks" />}
    {mode === 'external' && (<>
      <SettingInput label="Text-to-speech address" value={voiceSettings.externalTtsUrl} onChange={(v) => voiceSettings.updateVoiceSettings({ externalTtsUrl: v })} placeholder="http://localhost:8880/v1/audio/speech" />
      <SettingInput label="Voice name" value={voiceSettings.externalTtsVoice} onChange={(v) => voiceSettings.updateVoiceSettings({ externalTtsVoice: v })} placeholder="voice name (e.g. af_bella, alloy)" />
      <SettingInput label="Text-to-speech model" value={voiceSettings.externalTtsModel} onChange={(v) => voiceSettings.updateVoiceSettings({ externalTtsModel: v })} placeholder="model (empty sends tts-1)" />
      <OllamaSpeechPreset
        hint="Any OpenAI-compatible TTS endpoint works (e.g. Kokoro-FastAPI, or Ollama 0.40.13+ with LFM3 Audio). With a model and no voice, the engine speaks in the model's own voice. Stays on your machine when the endpoint is local."
        onUse={() => voiceSettings.updateVoiceSettings({ externalTtsUrl: ollamaSpeechUrls(getOllamaBase()).tts, externalTtsModel: OLLAMA_SPEECH_MODEL, externalTtsVoice: '' })}
      />
    </>)}
    {/* #77 and B11: read aloud fell back to the system voice while this page
        showed a healthy check, so the recorded reason is said here. The voice
        of Voice says its own (PocketSpeechSetting). */}
    {fallback && !pocket && (
      <p className={`t-micro py-1.5 ${HINWEIS_TEXT.fehler}`} role="alert">
        {fallback}{mode === 'piper' ? ' If an antivirus quarantined Piper, whitelist it or reinstall the voice below.' : ''}
      </p>
    )}
    {pocket && <SettingsSubhead>When that voice cannot read a text</SettingsSubhead>}
    {(pocket || mode === 'piper' || mode === 'pocket') && <PiperSettings spare={pocket} />}
  </>)
}

/** Piper: the installer and its voice. `spare` = it only stands in. */
function PiperSettings({ spare }: { spare: boolean }) {
  const voiceSettings = useVoiceStore()
  const [tts, ttsDo] = useReducer(ttsReducer, initialProbe<TtsProbe>())
  const [installedVoices, setInstalledVoices] = useState<string[]>([])
  const [voiceBusy, setVoiceBusy] = useState(false)
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const setTtsAvailable = useVoiceStore((s) => s.setTtsAvailable)

  const refreshTts = useCallback(() => {
    ttsDo({ type: 'probing' })
    // Read the voice at call time rather than closing over it. It is what
    // every caller already means — handlePickVoice sets the new voice and
    // then asks "is TTS available now?", which is a question about the NEW
    // voice — and it keeps this callback free of a dependency that changes.
    return checkTtsAvailable(useVoiceStore.getState().piperVoice)
      .then((s) => {
        ttsDo({ type: 'probed', probe: s })
        // Same as STT: drive the read-aloud button availability from this probe
        // so it lights up right after the in-app install.
        setTtsAvailable(!!s.available)
      })
      .catch(() => ttsDo({ type: 'probeFailed' }))
  }, [setTtsAvailable])

  const refreshVoices = useCallback(
    () =>
      listInstalledPiperVoices()
        .then(setInstalledVoices)
        // Level (a): silent on purpose. This only fills the voice DROPDOWN. If
        // the list cannot be read the dropdown stays on its last contents and
        // every real action here — picking a voice, downloading one — reports
        // its own failure through setVoiceError below. A second message for
        // "the list did not refresh" would be noise on a screen that already
        // says what went wrong.
        .catch(() => {}),
    [],
  )

  useEffect(() => {
    void refreshTts()
    void refreshVoices()
  }, [refreshTts, refreshVoices])

  // Install Piper neural TTS (pip + voice download) the same end-user way as
  // whisper, polling install_tts_status until done, then re-checking the badge.
  const handleInstallTts = async () => {
    if (tts.installing) return
    ttsDo({ type: 'installStart' })
    try {
      await backendCall('install_tts')
      const start = Date.now()
      // Endlosschleife mit Ausstiegen im Rumpf (complete / error / 10-min-Kappe).
      // Hier stand eine Unterdrueckung von `no-constant-condition`. Die Regel
      // laeuft in diesem Baum mit `checkLoops: 'allExceptWhileTrue'` und hat
      // genau diese Form nie beanstandet — die Zeile unterdrueckte nichts.
      while (true) {
        await new Promise((r) => setTimeout(r, 2000))
        let s: { status?: string; error?: string } = {}
        try {
          s = await backendCall<{ status?: string; error?: string }>('install_tts_status')
        } catch { /* transient — keep polling */ }
        if (s.status === 'complete') break
        if (s.status === 'error') {
          ttsDo({ type: 'installFailed', error: withInstallerOutput('Installing read aloud did not finish.', s.error) })
          break
        }
        if (Date.now() - start > 600_000) {
          ttsDo({ type: 'installFailed', error: 'Install is taking unusually long, check the logs / try again.' })
          break
        }
      }
    } catch (e) {
      ttsDo({ type: 'installFailed', error: e instanceof Error ? e.message : String(e) })
    } finally {
      ttsDo({ type: 'installDone' })
      await refreshTts()
    }
  }

  // Pick a Piper voice. If it isn't on disk yet, download it (~63 MB), then
  // re-check the installed list + TTS availability. The selection is applied
  // optimistically (so the dropdown reflects the pick) but REVERTED if the
  // download fails — otherwise piperVoice pointed at a missing model and every
  // read fell back to the Windows SAPI voice (#77).
  const handlePickVoice = async (id: string) => {
    setVoiceError(null)
    const prev = voiceSettings.piperVoice
    voiceSettings.setPiperVoice(id)
    if (installedVoices.includes(id)) return
    setVoiceBusy(true)
    try {
      await downloadPiperVoice(id)
      await refreshVoices()
      await refreshTts()
    } catch (e) {
      voiceSettings.setPiperVoice(prev)
      setVoiceError(e instanceof Error ? e.message : String(e))
    } finally {
      setVoiceBusy(false)
    }
  }

  return (<>
    <EngineStatus
      name="Piper neural"
      detail={tts.probe?.available
        ? (spare ? 'Reads English when the voice above cannot.' : 'Reads answers aloud.')
        : `${spare ? 'Reads English when the voice above cannot.' : 'Required for read-aloud.'} Installs Piper + a neural voice locally (~63 MB).`}
      state={tts}
      onInstall={needsInstall(tts) ? () => void handleInstallTts() : null}
      installTitle="Download + install Piper neural TTS + a voice (~63 MB)"
    />
    {/* Picking a voice that is not on disk yet downloads it (~63 MB). */}
    <SettingRow
      label={spare ? 'Piper voice' : 'Voice'}
      htmlFor="piper-voice"
      after={voiceBusy ? <Loader2 size={12} className="animate-spin text-gray-500" /> : undefined}
      hint={voiceBusy ? 'Downloading voice (~63 MB)…' : voiceError ? <span role="alert" className={HINWEIS_TEXT.fehler}>{voiceError}</span> : undefined}
    >
      <select id="piper-voice" value={voiceSettings.piperVoice} onChange={(e) => void handlePickVoice(e.target.value)} disabled={voiceBusy} className="set-field">
        {PIPER_VOICES.map((v) => (
          <option key={v.id} value={v.id}>{v.label}{installedVoices.includes(v.id) ? '' : ', download'}</option>
        ))}
      </select>
    </SettingRow>
  </>)
}

function SettingInput({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <SettingRow label={label}>
      <input aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} className="set-field w-[300px]" />
    </SettingRow>
  )
}

/** Fills in the local Ollama address and LFM3 Audio (N1). Fills only, it pulls nothing. */
function OllamaSpeechPreset({ hint, onUse }: { hint: string; onUse: () => void }) {
  return (
    <SettingRow label="LFM3 Audio in Ollama" hint={hint}>
      <button type="button" onClick={onUse} className="set-btn">Use LFM3 Audio in Ollama</button>
    </SettingRow>
  )
}

/** N1: what "LU Engine" means for speech. The engine runs one model, the chat model. */
function EngineSpeechNote({ what }: { what: 'hears' | 'speaks' }) {
  return (
    <p className="t-micro text-gray-500 py-2">
      The LU Engine {what} with the model it has loaded, so that model must take sound: LFM3 Audio or LFM3 Omni (get them in Models). Chat with it in the LU Engine, and dictation and read-aloud use the same model. Nothing is installed.
    </p>
  )
}
