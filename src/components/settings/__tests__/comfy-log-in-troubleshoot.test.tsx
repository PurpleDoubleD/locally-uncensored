// @vitest-environment jsdom
/**
 * GH #368: "Is there a way to view specific logs for ComfyUI?" There was
 * none: its output lived in memory. LU now writes comfyui.log next to its
 * own log, and Settings, General, Troubleshoot shows where.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, cleanup } from '@testing-library/react'

const answer = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('../../../api/backend', () => ({
  isTauri: () => true,
  backendCall: vi.fn(async () => answer.value),
}))

import { LogFileSettings } from '../LogFileSettings'

const base = {
  dir: 'C:\\Users\\a\\AppData\\Local\\lu-labs\\logs',
  file: 'C:\\Users\\a\\AppData\\Local\\lu-labs\\logs\\lu.2026-12-17.log',
  exists: true,
  size_bytes: 2048,
}

describe('GH #368: the ComfyUI log under Troubleshoot', () => {
  beforeEach(() => cleanup())

  it('shows the ComfyUI log path and its size where ComfyUI runs', async () => {
    answer.value = { ...base, comfyui: { file: `${base.dir}\\comfyui.log`, exists: true, size_bytes: 4096 } }
    render(<LogFileSettings />)
    await waitFor(() => expect(screen.getByText(`${base.dir}\\comfyui.log`)).toBeTruthy())
    expect(screen.getByText(/^ComfyUI output: /)).toBeTruthy()
    expect(screen.getByText(/add the ComfyUI log from the same folder/)).toBeTruthy()
  })

  it('says ComfyUI has not run yet when the file is not there', async () => {
    answer.value = { ...base, comfyui: { file: `${base.dir}\\comfyui.log`, exists: false, size_bytes: 0 } }
    render(<LogFileSettings />)
    await waitFor(() => expect(screen.getByText('ComfyUI has not run yet')).toBeTruthy())
  })

  it('shows no ComfyUI line where LU never runs ComfyUI (macOS)', async () => {
    answer.value = { ...base, comfyui: null }
    render(<LogFileSettings />)
    await waitFor(() => expect(screen.getByText(base.file)).toBeTruthy())
    expect(screen.queryByText(/comfyui\.log/)).toBeNull()
    expect(screen.queryByText(/ComfyUI log/)).toBeNull()
  })
})
