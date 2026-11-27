// @vitest-environment jsdom
/**
 * W59 (Discord, 23.11.2026): what "Sections" and "One pass" are. The line
 * under the choice says what the chosen way does and when to take which.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/sections-or-one-pass-w59.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LongVideoControls } from '../LongVideoControls'
import { useCreateStore } from '../../../../stores/createStore'

const MODEL = 'wan2.1_t2v_14B_fp8_e4m3fn.safetensors'

beforeEach(() => {
  useCreateStore.setState({
    videoModelList: [{ name: MODEL, type: 'wan' }] as never,
    longVideoSeconds: 12, longVideoMode: 'sections', fps: 16, frames: 81,
  })
})
afterEach(cleanup)

describe('W59: Sections and One pass are explained where they are chosen', () => {
  it('Sections says what it does and that it is for action, and when One pass is better', () => {
    render(<LongVideoControls model={MODEL} intent="video" />)
    const note = screen.getByTestId('long-video-note').textContent ?? ''
    expect(note).toMatch(/^Sections: made in 5\.1 s pieces/)
    expect(note).toContain('Best for action')
    expect(note).toContain('One pass keeps calm scenes more even')
  })

  it('One pass says what it does and what it is best for', () => {
    render(<LongVideoControls model={MODEL} intent="video" />)
    fireEvent.click(screen.getByRole('radio', { name: 'One pass' }))
    expect(screen.getByTestId('long-video-note').textContent).toBe('One pass: the whole length in one run. Keeps the scene even, but motion may repeat. Best for calm scenes.')
  })
})
