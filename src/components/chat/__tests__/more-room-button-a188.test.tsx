// @vitest-environment jsdom
/** A188: the button under an answer the full graphics card stopped. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const restart = vi.fn(async () => undefined)
vi.mock('../../../api/more-room', () => ({ restartWithMoreRoom: (...a: unknown[]) => restart(...(a as [])) }))
import { MoreRoomButton } from '../MoreRoomButton'

afterEach(() => { cleanup(); restart.mockReset() })

describe('MoreRoomButton', () => {
  it('loads the model again, then writes the answer again once', async () => {
    const retry = vi.fn()
    render(<MoreRoomButton how="retry" model="openai::m" onRetry={retry} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again with more room' }))
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1))
    expect(restart).toHaveBeenCalledWith('openai::m')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('an Agent or Code run is not repeated by itself', async () => {
    const retry = vi.fn()
    render(<MoreRoomButton how="restart" model="openai::m" onRetry={retry} />)
    fireEvent.click(screen.getByRole('button', { name: 'Load again with more room' }))
    await screen.findByText(/Send a message to go on/)
    expect(retry).not.toHaveBeenCalled()
  })

  it('a start that fails is said, and the answer is not asked for', async () => {
    restart.mockRejectedValueOnce(new Error('the file is gone'))
    const retry = vi.fn()
    render(<MoreRoomButton how="retry" model="openai::m" onRetry={retry} />)
    fireEvent.click(screen.getByRole('button'))
    await screen.findByText('the file is gone')
    expect(retry).not.toHaveBeenCalled()
  })
})
