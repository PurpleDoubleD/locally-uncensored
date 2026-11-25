// @vitest-environment jsdom
/**
 * Enter while the microphone records (3.1.4, from the field on Windows: only
 * another click on the microphone ended a dictation).
 *
 * Cause: the key went the send path. With "Enter sends" and an empty field
 * handleSend did nothing; with words in the field it sent those and dropped
 * the take; with "Enter adds a line" it only broke the line. Now:
 *  - "Enter sends": Enter ends the take, waits for its words and sends them.
 *  - "Enter adds a line": Enter ends the take, the words stay in the field.
 *  - Shift+Enter stays a new line and leaves the take running.
 *  - Escape drops the take and sends nothing.
 *
 * Run: npx vitest run src/components/chat/__tests__/enter-ends-the-dictation.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useImperativeHandle, type Ref } from 'react'
import { dictationKeyAction } from '../../../lib/enter-key'
import { useSettingsStore } from '../../../stores/settingsStore'
import { useVoiceStore } from '../../../stores/voiceStore'

/** What the fake microphone will hand back when the take ends. */
const take = vi.hoisted(() => ({ words: 'hello from the mic', finish: 0, cancel: 0, endOnSend: 0, delayMs: 30 }))

vi.mock('../VoiceButton', () => ({
  VoiceButton: ({ ref, onRecordingChange, onTranscript }: {
    ref?: Ref<unknown>
    onRecordingChange?: (r: boolean) => void
    onTranscript: (t: string) => void
  }) => {
    useImperativeHandle(ref, () => ({
      endOnSend: () => { take.endOnSend++; onRecordingChange?.(false) },
      cancel: () => { take.cancel++; onRecordingChange?.(false) },
      finish: async () => {
        take.finish++
        onRecordingChange?.(false)
        // The transcription takes a moment, as the real one does.
        await new Promise((r) => setTimeout(r, take.delayMs))
        if (take.words) onTranscript(take.words)
        return take.words
      },
    }))
    // A take that starts and hears its first sound at once.
    return <button type="button" onClick={() => { onRecordingChange?.(true); useVoiceStore.getState().setMicLive(Date.now()) }}>fake start</button>
  },
}))

import { ChatInput } from '../ChatInput'

beforeEach(() => {
  take.words = 'hello from the mic'
  take.finish = 0
  take.cancel = 0
  take.endOnSend = 0
})

afterEach(() => {
  cleanup()
  useSettingsStore.getState().updateSettings({ enterKey: 'send' })
  useVoiceStore.getState().setMicLive(null)
})

function composer(onSend: (text: string) => void, typed = '') {
  const view = render(<ChatInput onSend={(text) => onSend(text)} onStop={() => {}} isGenerating={false} modelReady={() => true} />)
  const field = view.container.querySelector('textarea[data-lu-composer]') as HTMLTextAreaElement
  if (typed) fireEvent.change(field, { target: { value: typed } })
  act(() => { fireEvent.click(screen.getByText('fake start')) })
  expect(screen.getByTestId('mic-level-trace')).toBeTruthy()
  return field
}

describe('the key while dictating (pure)', () => {
  const k = (key: string, extra: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing: boolean }> = {}) =>
    ({ key, shiftKey: false, ctrlKey: false, metaKey: false, ...extra })

  it('"Enter sends": Enter ends and sends', () => {
    expect(dictationKeyAction(k('Enter'), 'send')).toBe('finish-send')
  })
  it('"Enter adds a line": Enter only ends, Ctrl/Cmd+Enter ends and sends', () => {
    expect(dictationKeyAction(k('Enter'), 'newline')).toBe('finish')
    expect(dictationKeyAction(k('Enter', { ctrlKey: true }), 'newline')).toBe('finish-send')
    expect(dictationKeyAction(k('Enter', { metaKey: true }), 'newline')).toBe('finish-send')
  })
  it('Shift+Enter and an input method key are left alone, Escape cancels', () => {
    expect(dictationKeyAction(k('Enter', { shiftKey: true }), 'send')).toBe('none')
    expect(dictationKeyAction(k('Enter', { shiftKey: true }), 'newline')).toBe('none')
    expect(dictationKeyAction(k('Enter', { isComposing: true }), 'send')).toBe('none')
    expect(dictationKeyAction(k('Escape'), 'send')).toBe('cancel')
    expect(dictationKeyAction(k('a'), 'send')).toBe('none')
  })
})

describe('the composer while dictating', () => {
  it('"Enter sends": Enter ends the take, waits for the words and sends them', async () => {
    const onSend = vi.fn()
    const field = composer(onSend)
    const notPrevented = fireEvent.keyDown(field, { key: 'Enter' })
    expect(notPrevented).toBe(false)
    expect(take.finish).toBe(1)
    // Not sent before the words are there.
    expect(onSend).not.toHaveBeenCalled()
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello from the mic'))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(take.endOnSend).toBe(0)
    expect(field.value).toBe('')
    expect(screen.queryByTestId('mic-level-trace')).toBeNull()
  })

  it('"Enter sends": the words join what was typed before the take', async () => {
    const onSend = vi.fn()
    const field = composer(onSend, 'Note:')
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('Note: hello from the mic'))
  })

  it('"Enter sends": a take with no words sends what the field held', async () => {
    take.words = ''
    const onSend = vi.fn()
    const field = composer(onSend, 'typed text')
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(take.finish).toBe(1))
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('typed text'))
  })

  it('"Enter sends": a second Enter while the words come in does not send twice', async () => {
    const onSend = vi.fn()
    const field = composer(onSend)
    fireEvent.keyDown(field, { key: 'Enter' })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 60))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(take.finish).toBe(1)
  })

  it('"Enter adds a line": Enter ends the take and leaves the words in the field', async () => {
    useSettingsStore.getState().updateSettings({ enterKey: 'newline' })
    const onSend = vi.fn()
    const field = composer(onSend)
    const notPrevented = fireEvent.keyDown(field, { key: 'Enter' })
    expect(notPrevented).toBe(false) // no line break, the key ends the take
    expect(take.finish).toBe(1)
    await waitFor(() => expect(field.value).toBe('hello from the mic'))
    await new Promise((r) => setTimeout(r, 60))
    expect(onSend).not.toHaveBeenCalled()
  })

  it('"Enter adds a line": Ctrl+Enter ends the take and sends', async () => {
    useSettingsStore.getState().updateSettings({ enterKey: 'newline' })
    const onSend = vi.fn()
    const field = composer(onSend)
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello from the mic'))
  })

  it('Shift+Enter is a new line and the take runs on', () => {
    for (const mode of ['send', 'newline'] as const) {
      useSettingsStore.getState().updateSettings({ enterKey: mode })
      const onSend = vi.fn()
      const field = composer(onSend)
      const notPrevented = fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
      expect(notPrevented).toBe(true)
      expect(take.finish).toBe(0)
      expect(onSend).not.toHaveBeenCalled()
      expect(screen.getByTestId('mic-level-trace')).toBeTruthy()
      cleanup()
    }
  })

  it('Escape drops the take, sends nothing and gives the field back as it was', async () => {
    const onSend = vi.fn()
    const field = composer(onSend, 'kept')
    fireEvent.change(field, { target: { value: 'kept half a word' } }) // an interim word
    const notPrevented = fireEvent.keyDown(field, { key: 'Escape' })
    expect(notPrevented).toBe(false)
    expect(take.cancel).toBe(1)
    expect(take.finish).toBe(0)
    expect(field.value).toBe('kept')
    expect(screen.queryByTestId('mic-level-trace')).toBeNull()
    await new Promise((r) => setTimeout(r, 60))
    expect(onSend).not.toHaveBeenCalled()
  })

  it('a started take puts the focus into the field, so Enter and Escape reach it', () => {
    const view = render(<ChatInput onSend={() => {}} onStop={() => {}} isGenerating={false} modelReady={() => true} />)
    const field = view.container.querySelector('textarea[data-lu-composer]') as HTMLTextAreaElement
    const mic = screen.getByText('fake start')
    mic.focus()
    expect(document.activeElement).toBe(mic)
    act(() => { fireEvent.click(mic) })
    expect(document.activeElement).toBe(field)
  })

  it('without a take Enter and Escape do what they always did', () => {
    const onSend = vi.fn()
    const view = render(<ChatInput onSend={(text) => onSend(text)} onStop={() => {}} isGenerating={false} modelReady={() => true} />)
    const field = view.container.querySelector('textarea[data-lu-composer]') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: 'typed' } })
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(true)
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('typed')
    expect(take.finish + take.cancel).toBe(0)
  })

  it('the Send button while dictating ends the take, waits for the words and sends all of it', async () => {
    const onSend = vi.fn()
    composer(onSend, 'Note:')
    const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    expect(take.finish).toBe(1)
    expect(take.endOnSend).toBe(0)
    expect(onSend).not.toHaveBeenCalled()
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('Note: hello from the mic'))
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('the Send button is live while dictating into an empty field, and a double click sends once', async () => {
    const onSend = vi.fn()
    composer(onSend)
    const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    fireEvent.click(send)
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello from the mic'))
    await new Promise((r) => setTimeout(r, 60))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(take.finish).toBe(1)
  })

  it('the Send button still works and gets no click event as its text', () => {
    const onSend = vi.fn()
    const view = render(<ChatInput onSend={(text) => onSend(text)} onStop={() => {}} isGenerating={false} modelReady={() => true} />)
    const field = view.container.querySelector('textarea[data-lu-composer]') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: 'by button' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect(onSend).toHaveBeenCalledWith('by button')
  })
})
