/**
 * 3.1.4: the voice of Voice (Pocket TTS) is the default of read-aloud. A
 * saved "piper" from before was the old default, saved because the whole
 * engine choice is saved (#58), and becomes "pocket". External HTTP and the
 * LU Engine were chosen, and stay.
 *
 * Run: npx vitest run src/stores/__tests__/voice-default-pocket.test.ts
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_TTS_MODE, VOICE_STORE_VERSION, migrateVoiceSettings, useVoiceStore } from '../voiceStore'

describe('read-aloud defaults to the voice of Voice', () => {
  it('a fresh install and a reset read with Pocket TTS', () => {
    expect(DEFAULT_TTS_MODE).toBe('pocket')
    useVoiceStore.setState({ ttsMode: 'external' })
    useVoiceStore.getState().resetVoiceDefaults()
    expect(useVoiceStore.getState().ttsMode).toBe('pocket')
  })

  it('the old default "piper" moves to "pocket", the rest of the settings stay', () => {
    const before = { ttsMode: 'piper', piperVoice: 'en_US-amy-medium', ttsEnabled: true, autoReadAloud: true }
    expect(migrateVoiceSettings(before, 0)).toEqual({ ...before, ttsMode: 'pocket' })
  })

  it('a chosen External HTTP or LU Engine stays', () => {
    const external = { ttsMode: 'external', externalTtsUrl: 'http://localhost:8880/v1/audio/speech' }
    expect(migrateVoiceSettings(external, 0)).toEqual(external)
    expect(migrateVoiceSettings({ ttsMode: 'engine' }, 0)).toEqual({ ttsMode: 'engine' })
  })

  it('Piper picked after the change is a choice and stays', () => {
    expect(VOICE_STORE_VERSION).toBe(1)
    expect(migrateVoiceSettings({ ttsMode: 'piper' }, 1)).toEqual({ ttsMode: 'piper' })
  })

  it('a store that holds nothing yet is left alone', () => {
    expect(migrateVoiceSettings(null, 0)).toBeNull()
    expect(migrateVoiceSettings(undefined, 0)).toBeUndefined()
  })
})
