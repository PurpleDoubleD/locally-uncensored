// @vitest-environment jsdom
/**
 * Settings opened while the voice setup runs (test app, 27.11.2026): the
 * requirements are not read yet, and the block showed nothing, not even the
 * progress and its Cancel.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'

vi.mock('../../../api/voice-loop', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getVoiceLoopRequirements: vi.fn(() => new Promise(() => {})),
}))

import { PocketSpeechSetting } from '../PocketSpeechSetting'
import { useReadAloudSetupStore } from '../../../stores/readAloudSetupStore'

afterEach(() => {
  cleanup()
  useReadAloudSetupStore.setState({ offer: null, message: '', bytesDone: 0, bytesTotal: 0 })
})

describe('PocketSpeechSetting while a setup runs', () => {
  it('shows the progress and Cancel before the requirements are read', async () => {
    useReadAloudSetupStore.setState({
      offer: { kind: 'engine', bytes: 675_300_000, text: '' },
      message: 'Installing the voice packages.',
      bytesDone: 6_800_000,
      bytesTotal: 319_500_000,
    } as never)
    render(<PocketSpeechSetting />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText(/Installing the voice packages\./)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('shows nothing while idle and unread', async () => {
    const { container } = render(<PocketSpeechSetting />)
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toBe('')
  })
})
