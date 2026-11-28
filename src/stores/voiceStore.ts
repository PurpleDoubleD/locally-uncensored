import type { SttMode, TtsMode } from "../lib/speech-route";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { safeJSONStorage } from "../lib/storage-quota"
import { VOICE_WORK_DEFAULTS } from "../lib/voice/work-scope"
import type { VoiceWorkScope } from "../lib/voice/work-scope"
import type { AgentWorkspace } from "../types/agent-workspace"
import type { VoiceTalkMode } from "../lib/voice/mic-gate"

interface VoiceState {
  // Transient state (not persisted)
  isRecording: boolean;
  /** When the running take delivered its first real sound (ms epoch), null
   *  before that and between takes. Until then the microphone button shows
   *  that it is starting and no trace is drawn (3.1.4). */
  micLiveAt: number | null;
  isTranscribing: boolean;
  isSpeaking: boolean;
  transcript: string;
  // Whether local Whisper STT is actually available. Probed at startup and
  // after the in-app install — transient (re-probed every launch) so a stale
  // "available" can never light up the mic on a machine where Whisper is gone,
  // and a fresh install lights it up without a restart.
  sttAvailable: boolean;
  /** Whether Parakeet dictation (#233) is installed on this desktop. Same
   *  transient probe model as sttAvailable: re-read every launch and after
   *  its download, never persisted. */
  parakeetReady: boolean;
  // Whether local neural TTS (Piper) is installed + a voice model is present.
  // Same transient/probe model as sttAvailable.
  ttsAvailable: boolean;
  /** #77: why the last read-aloud fell back to the system voice
   *  although Piper is installed + selected. Transient, shown in Settings —
   *  the silent fallback made this class of failure undiagnosable. */
  ttsFallbackReason: string | null;
  /** Last dictation/transcription failure (human-readable, e.g. the cloud
   *  route's 429 "monthly credit budget exhausted") — shown by VoiceButton
   *  instead of silently dropping the take. Transient. */
  sttError: string | null;
  /** A dictation take whose transcription failed is kept for another try
   *  (lib/dictation-retry.ts). Only ever true on a phone. Transient. */
  retryTakeReady: boolean;

  // Persisted settings
  /** UNUSED, kept only so a persisted store from an older build still parses.
   *  Nothing reads it and Settings offers no switch for it: the microphone is
   *  gated on `sttAvailable` (a fresh probe of what is installed) plus cloud
   *  voice. Do not write user-facing copy against this flag. The mic tooltip
   *  used to say "Speech-to-text off. Enable it in Settings" and named exactly
   *  this dead flag as the cause, while the real cause was a missing
   *  faster-whisper (Gegenprobe 2026-08-30). Whether it gets removed or grown
   *  into a real switch is open (design question to the owner). */
  sttEnabled: boolean;
  ttsEnabled: boolean;
  /** Read each finished response aloud automatically (#77). Opt-in,
   *  default OFF — TTS on only surfaces the manual per-message Speaker button;
   *  this additionally auto-reads when the turn completes. */
  autoReadAloud: boolean;
  /** Selected Piper neural voice id (e.g. "en_US-lessac-medium"). */
  piperVoice: string;
  /** Browser SpeechSynthesis voice — only the fallback when neural is off. */
  ttsVoice: string;
  ttsRate: number;
  ttsPitch: number;
  /** TTS engine of read-aloud: Pocket TTS in the voice of Voice (default
   *  since 3.1.4), Piper, a user-configured external HTTP endpoint
   *  (OpenAI-compatible, e.g. Kokoro-FastAPI, GitHub #58) or the LU Engine. */
  ttsMode: TtsMode;
  /** External TTS endpoint URL, e.g. http://localhost:8880/v1/audio/speech. */
  externalTtsUrl: string;
  /** Voice name passed to the external engine (e.g. "af_bella" / "alloy"). */
  externalTtsVoice: string;
  /** Model name for the external TTS engine; empty sends OpenAI's "tts-1".
   *  Ollama needs its own name here, e.g. "lfm3-audio:2b" (N1). */
  externalTtsModel: string;
  /** Speech-to-text engine for dictation: the local faster-whisper, an
   *  OpenAI-compatible /v1/audio/transcriptions endpoint such as Ollama
   *  serving LFM3 Audio, or the LU Engine with LFM3 Audio/Omni loaded (N1,
   *  lib/speech-route.ts). */
  sttMode: SttMode;
  /** External STT endpoint, e.g. http://localhost:11434/v1/audio/transcriptions. */
  externalSttUrl: string;
  /** Model the external STT endpoint transcribes with, e.g. "lfm3-audio:2b". */
  externalSttModel: string;
  /** MiniMax voice for the cloud TTS endpoint (appMode 'cloud'). */
  cloudTtsVoice: string;
  /** The microphone for dictation and Voice, empty for the system default. */
  micId: string;
  /** The name of that microphone, to show it and to find it again while it is unplugged or under a new id. */
  micLabel: string;
  /** Voice surface: a session starts with the microphone muted. */
  loopStartMuted: boolean;
  /** Voice surface: a short quiet sound says that a session is listening. */
  loopStartSound: boolean;
  /** Voice surface (W52): hands-free, or heard only while Space or the mic button is held. */
  loopTalkMode: VoiceTalkMode;
  /** Voice surface (W52): microphone threshold 0 to 100, sound under it is not heard. 0 is off. */
  loopMicThreshold: number;
  /** Voice surface (W52): echo protection, nothing is heard while the answer plays. */
  loopEchoGuard: boolean;
  /** Voice surface: the model may use the agent tools. Off, it talks and searches the web (GitHub #187). */
  loopAgent: boolean;
  /** Voice surface: where the tools may work. */
  loopScope: VoiceWorkScope;
  /** Voice surface: the folder picked there, null for the default folder or the session's own. */
  loopWorkspace: AgentWorkspace | null;
  /** Voice surface: the user confirmed once what "Whole computer" means. */
  loopComputerConfirmed: boolean;
  /** Voice surface: the model may think before it answers, and the thought is shown. */
  loopThinking: boolean;
  /** Voice surface: how long a thought may get, in tokens. */
  loopThinkingBudget: number;

  // Actions
  setRecording: (recording: boolean) => void;
  setMicLive: (at: number | null) => void;
  setTranscribing: (transcribing: boolean) => void;
  setSpeaking: (speaking: boolean) => void;
  setTranscript: (transcript: string) => void;
  setSttAvailable: (available: boolean) => void;
  setParakeetReady: (ready: boolean) => void;
  setTtsAvailable: (available: boolean) => void;
  setTtsFallbackReason: (reason: string | null) => void;
  setSttError: (error: string | null) => void;
  setRetryTakeReady: (ready: boolean) => void;
  setPiperVoice: (voice: string) => void;
  updateVoiceSettings: (
    settings: Partial<{
      sttEnabled: boolean;
      ttsEnabled: boolean;
      autoReadAloud: boolean;
      ttsVoice: string;
      ttsRate: number;
      ttsPitch: number;
      ttsMode: TtsMode;
      externalTtsUrl: string;
      externalTtsVoice: string;
      externalTtsModel: string;
      sttMode: SttMode;
      externalSttUrl: string;
      externalSttModel: string;
      cloudTtsVoice: string;
      micId: string;
      micLabel: string;
      loopStartMuted: boolean;
      loopStartSound: boolean;
      loopTalkMode: VoiceTalkMode;
      loopMicThreshold: number;
      loopEchoGuard: boolean;
      loopAgent: boolean;
      loopScope: VoiceWorkScope;
      loopWorkspace: AgentWorkspace | null;
      loopComputerConfirmed: boolean;
      loopThinking: boolean;
      loopThinkingBudget: number;
    }>
  ) => void;
  resetTransient: () => void;
  /** GitHub #59 — restore the persisted voice settings to factory defaults.
   *  Transient probe state (sttAvailable/ttsAvailable) is left alone: it
   *  reflects what is installed on disk, not a preference. */
  resetVoiceDefaults: () => void;
}

/** Read-aloud speaks in the voice of Voice unless the user picked another engine (3.1.4). */
export const DEFAULT_TTS_MODE: TtsMode = "pocket";

/** 1: 3.1.4, Pocket TTS became the default of read-aloud. */
export const VOICE_STORE_VERSION = 1;

/**
 * Settings saved by an older LU, brought to this version.
 *
 * Before 3.1.4 every install stored ttsMode "piper", because that was the
 * default and the whole engine choice is saved (GitHub #58). A stored "piper"
 * therefore says nothing about a choice, and David's decision of 25.11.2026
 * is that read-aloud uses the voice of Voice: it becomes "pocket". Piper
 * still reads when Pocket TTS cannot (lib/read-aloud.ts). Who picked
 * External HTTP or the LU Engine made a choice, and keeps it.
 */
export function migrateVoiceSettings(persisted: unknown, version: number): unknown {
  if (!persisted || typeof persisted !== "object") return persisted;
  const state = { ...(persisted as Record<string, unknown>) };
  if (version < 1 && (state.ttsMode === "piper" || state.ttsMode === undefined)) {
    state.ttsMode = DEFAULT_TTS_MODE;
  }
  return state;
}

export const useVoiceStore = create<VoiceState>()(
  persist(
    (set) => ({
      // Transient state
      isRecording: false,
      micLiveAt: null,
      isTranscribing: false,
      isSpeaking: false,
      transcript: "",
      sttAvailable: false,
      parakeetReady: false,
      ttsAvailable: false,
      ttsFallbackReason: null,
      sttError: null,
      retryTakeReady: false,

      // Persisted settings — voice OFF by default (2026-06-07:
      // "tts und stt standardmäßig AUS und nicht immer automatisch vorlesen").
      // STT and TTS are opt-in. TTS on surfaces the per-message read-aloud
      // Speaker button; auto-reading is a SEPARATE opt-in (autoReadAloud, default
      // OFF) so "always read aloud" stays off unless the user asks for it (#77).
      sttEnabled: false,
      ttsEnabled: false,
      autoReadAloud: false,
      piperVoice: "en_US-lessac-medium",
      ttsVoice: "",
      ttsRate: 1.0,
      ttsPitch: 1.0,
      ttsMode: DEFAULT_TTS_MODE,
      externalTtsUrl: "",
      externalTtsVoice: "",
      externalTtsModel: "",
      sttMode: "whisper",
      externalSttUrl: "",
      externalSttModel: "",
      cloudTtsVoice: "Wise_Woman",
      micId: "",
      micLabel: "",
      loopStartMuted: false,
      loopStartSound: true,
      loopTalkMode: "hands-free",
      loopMicThreshold: 0,
      loopEchoGuard: false,
      ...VOICE_WORK_DEFAULTS,

      // Actions
      // A take that ends takes its "live" mark with it.
      setRecording: (recording) => set(recording ? { isRecording: true } : { isRecording: false, micLiveAt: null }),
      setMicLive: (at) => set({ micLiveAt: at }),
      setTranscribing: (transcribing) => set({ isTranscribing: transcribing }),
      setSpeaking: (speaking) => set({ isSpeaking: speaking }),
      setTranscript: (transcript) => set({ transcript }),
      setSttAvailable: (available) => set({ sttAvailable: available }),
      setParakeetReady: (ready) => set({ parakeetReady: ready }),
      setTtsAvailable: (available) => set({ ttsAvailable: available }),
      setTtsFallbackReason: (reason) => set({ ttsFallbackReason: reason }),
      setSttError: (error) => set({ sttError: error }),
      setRetryTakeReady: (ready) => set({ retryTakeReady: ready }),
      setPiperVoice: (voice) => set({ piperVoice: voice }),

      // A fallback reason belongs to the engine that failed: switching the
      // engine drops it, so a Piper reason never shows under External (B11).
      updateVoiceSettings: (settings) => set((state) => ({
        ...state,
        ...settings,
        ...(settings.ttsMode !== undefined && settings.ttsMode !== state.ttsMode ? { ttsFallbackReason: null } : {}),
      })),

      resetTransient: () =>
        set({
          isRecording: false,
          micLiveAt: null,
          isTranscribing: false,
          isSpeaking: false,
          transcript: "",
          sttError: null,
        }),

      resetVoiceDefaults: () =>
        set({
          sttEnabled: false,
          ttsEnabled: false,
          autoReadAloud: false,
          piperVoice: "en_US-lessac-medium",
          ttsVoice: "",
          ttsRate: 1.0,
          ttsPitch: 1.0,
          ttsMode: DEFAULT_TTS_MODE,
          externalTtsUrl: "",
          externalTtsVoice: "",
          externalTtsModel: "",
          sttMode: "whisper",
          externalSttUrl: "",
          externalSttModel: "",
          cloudTtsVoice: "Wise_Woman",
          micId: "",
      micLabel: "",
          loopStartMuted: false,
          loopStartSound: true,
          loopTalkMode: "hands-free",
          loopMicThreshold: 0,
          loopEchoGuard: false,
          ...VOICE_WORK_DEFAULTS,
        }),
    }),
    {
      name: "locally-uncensored-voice",
      storage: safeJSONStorage(),
      version: VOICE_STORE_VERSION,
      migrate: (persisted, version) => migrateVoiceSettings(persisted, version) as VoiceState,
      partialize: (state) => ({
        sttEnabled: state.sttEnabled,
        ttsEnabled: state.ttsEnabled,
        autoReadAloud: state.autoReadAloud,
        piperVoice: state.piperVoice,
        ttsVoice: state.ttsVoice,
        ttsRate: state.ttsRate,
        ttsPitch: state.ttsPitch,
        // GitHub #58 — persist the engine choice + external endpoint. Without
        // these the store reverts to ttsMode:"piper" with an empty URL on the
        // next launch, so picking "External HTTP" never sticks and the output
        // stays Piper (a user-batshon: "after saving it still shows Piper").
        ttsMode: state.ttsMode,
        externalTtsUrl: state.externalTtsUrl,
        cloudTtsVoice: state.cloudTtsVoice,
        externalTtsVoice: state.externalTtsVoice,
        externalTtsModel: state.externalTtsModel,
        sttMode: state.sttMode,
        externalSttUrl: state.externalSttUrl,
        externalSttModel: state.externalSttModel,
        micId: state.micId,
        micLabel: state.micLabel,
        loopStartMuted: state.loopStartMuted,
        loopStartSound: state.loopStartSound,
        loopTalkMode: state.loopTalkMode,
        loopMicThreshold: state.loopMicThreshold,
        loopEchoGuard: state.loopEchoGuard,
        loopAgent: state.loopAgent,
        loopScope: state.loopScope,
        loopWorkspace: state.loopWorkspace,
        loopComputerConfirmed: state.loopComputerConfirmed,
        loopThinking: state.loopThinking,
        loopThinkingBudget: state.loopThinkingBudget,
      }),
    }
  )
);
