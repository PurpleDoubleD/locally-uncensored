/**
 * @vitest-environment jsdom
 *
 * GitHub #237: the camera and screen buttons of a voice session. Off by
 * default, a clear on state, a reason when they cannot be used, and a
 * visible sign for as long as a source is on. Fake streams only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { VoiceSightButton, VoiceSightPreview } from '../VoiceSight'
import { setSightMedia, stopSight, useVoiceSightStore } from '../../../api/voice-sight'
import { useModelStore } from '../../../stores/modelStore'

function fakeStream() {
  const track = { stopped: false, stop() { this.stopped = true }, addEventListener() {} }
  return { track, stream: { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream }
}

let made: ReturnType<typeof fakeStream>[] = []
const getUserMedia = vi.fn(async () => { const s = fakeStream(); made.push(s); return s.stream })
const getDisplayMedia = vi.fn(async () => { const s = fakeStream(); made.push(s); return s.stream })

function both() {
  return render(createElement('div', null,
    createElement(VoiceSightPreview),
    createElement(VoiceSightButton, { kind: 'camera', className: 'side' }),
    createElement(VoiceSightButton, { kind: 'screen', className: 'side' }),
  ))
}

beforeEach(() => {
  made = []
  setSightMedia({ getUserMedia, getDisplayMedia })
  // jsdom has no media playback.
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {})
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  stopSight()
  setSightMedia(null)
  vi.restoreAllMocks()
})

describe('camera and screen buttons', () => {
  it('a model that cannot see pictures: both buttons off and say why', () => {
    useModelStore.setState({ activeModel: 'ollama::qwen3:8b', models: [] } as never)
    const view = both()
    for (const kind of ['camera', 'screen']) {
      const button = view.getByTestId(`voice-sight-${kind}`) as HTMLButtonElement
      expect(button.disabled).toBe(true)
      expect(button.title).toMatch(/cannot see pictures/)
    }
  })

  it('on with a click, clearly shown, and off again with the next click', async () => {
    useModelStore.setState({ activeModel: 'ollama::gemma3:4b', models: [] } as never)
    const view = both()
    const camera = view.getByTestId('voice-sight-camera')
    expect(camera.getAttribute('aria-pressed')).toBe('false')
    expect(view.queryByTestId('voice-sight-preview')).toBeNull()

    await act(async () => { fireEvent.click(camera) })
    await waitFor(() => expect(camera.getAttribute('aria-pressed')).toBe('true'))
    expect(camera.getAttribute('aria-label')).toBe('Turn camera off')
    expect(view.getByTestId('voice-sight-preview').textContent).toMatch(/Camera on/)

    await act(async () => { fireEvent.click(camera) })
    expect(made[0].track.stopped).toBe(true)
    expect(view.queryByTestId('voice-sight-preview')).toBeNull()
    expect(useVoiceSightStore.getState().kind).toBeNull()
  })

  it('the screen shows that it is shared', async () => {
    useModelStore.setState({ activeModel: 'ollama::gemma3:4b', models: [] } as never)
    const view = both()
    await act(async () => { fireEvent.click(view.getByTestId('voice-sight-screen')) })
    await waitFor(() => expect(view.getByTestId('voice-sight-preview').textContent).toMatch(/Sharing your screen/))
    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
  })
})
