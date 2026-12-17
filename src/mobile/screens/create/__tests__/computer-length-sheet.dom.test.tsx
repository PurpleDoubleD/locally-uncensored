// @vitest-environment jsdom
/**
 * GH #287: the settings sheet of "My computer" shows a Length slider for a
 * video model that brings its range, with that range and grid, and none for
 * a picture or a model from a computer that takes no length from the phone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComputerKind, ComputerKindInfo } from '../../../remote/desktopCreate'

const view = vi.hoisted(() => ({ kind: 'video' as string, info: null as unknown }))
vi.mock('../parts/computer-use', () => ({
  useComputerTool: () => ({
    caps: { state: 'ok' }, capsOk: null, row: [], tool: view.kind === 'image' ? 'image' : 'video', available: true, reason: '',
    limits: { min: 0, max: 1 }, used: [], kind: view.kind, info: view.info,
  }),
}))
vi.mock('../../../nav', () => ({ useSheet: () => ({ close: () => {} }) }))

import ComputerSettingsSheet from '../ComputerSettingsSheet'
import { __resetComputerFormForTests, useComputerForm } from '../parts/computer-form'

const H3 = { min: 5, max: 362, step: 17, default: 124, fps: 24 }
function stage(kind: ComputerKind, models: ComputerKindInfo['models']) {
  view.kind = kind
  view.info = { kind, available: true, reason: '', models, fields: [] } satisfies ComputerKindInfo
}

beforeEach(() => __resetComputerFormForTests())
afterEach(() => cleanup())

describe('the Length slider on the phone', () => {
  it('a video model with a range: the slider has its bounds and grid and starts at the usual length', () => {
    stage('video', [{ id: 'h3', name: 'MiniMax H3', frames: H3 }])
    render(<ComputerSettingsSheet />)
    const slider = screen.getByTestId('m-create-computer-field-frames').querySelector('input[type="range"]') as HTMLInputElement
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['5', '362', '17', '124'])
    expect(screen.getByTestId('m-create-computer-field-frames').textContent).toContain('5.2 s, 124 frames')
    fireEvent.change(slider, { target: { value: '362' } })
    expect(useComputerForm.getState().values.frames).toBe(362)
    expect(screen.getByTestId('m-create-computer-field-frames').textContent).toContain('15.1 s, 362 frames')
  })

  it('a start image clip takes it too', () => {
    stage('image-to-video', [{ id: 'h3', name: 'MiniMax H3', frames: H3 }])
    render(<ComputerSettingsSheet />)
    expect(screen.getByTestId('m-create-computer-field-frames')).toBeTruthy()
  })

  it('no slider for a picture or a model without a range', () => {
    stage('image', [{ id: 'flux', name: 'FLUX' }])
    render(<ComputerSettingsSheet />)
    expect(screen.queryByTestId('m-create-computer-field-frames')).toBeNull()
    cleanup()
    stage('video', [{ id: 'old', name: 'From an older computer' }])
    render(<ComputerSettingsSheet />)
    expect(screen.queryByTestId('m-create-computer-field-frames')).toBeNull()
  })
})
