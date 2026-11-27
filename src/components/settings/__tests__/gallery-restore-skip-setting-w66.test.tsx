// @vitest-environment jsdom
/**
 * W66: the list of folders the gallery restore leaves out lives in the LU
 * settings (ComfyUI section): a folder is added once, in its plain spelling,
 * and taken off again with its X.
 *
 * Run: npx vitest run src/components/settings/__tests__/gallery-restore-skip-setting-w66.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { GalleryRestoreSkipSetting } from '../GalleryRestoreSkipSetting'
import { useSettingsStore } from '../../../stores/settingsStore'

const skip = () => useSettingsStore.getState().settings.galleryRestoreSkip ?? []
const field = () => screen.getByRole('textbox', { name: 'Folder to leave out of the gallery restore' })

beforeEach(() => { useSettingsStore.getState().updateSettings({ galleryRestoreSkip: [] }) })
afterEach(cleanup)

describe('W66: the left-out folders in Settings', () => {
  it('adds a folder in its plain spelling, with Enter or the button', () => {
    render(<GalleryRestoreSkipSetting />)
    fireEvent.change(field(), { target: { value: ' \\my_workflows\\ ' } })
    fireEvent.keyDown(field(), { key: 'Enter' })
    fireEvent.change(field(), { target: { value: 'tests/old' } })
    fireEvent.click(screen.getByRole('button', { name: 'Leave out' }))
    expect(skip()).toEqual(['my_workflows', 'tests/old'])
    expect(screen.getByText('my_workflows')).toBeTruthy()
  })

  it('a folder already listed is not added twice, and says so', () => {
    useSettingsStore.getState().updateSettings({ galleryRestoreSkip: ['my_workflows'] })
    render(<GalleryRestoreSkipSetting />)
    fireEvent.change(field(), { target: { value: 'My_Workflows' } })
    expect((screen.getByRole('button', { name: 'Leave out' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/is left out already/)).toBeTruthy()
  })

  it('the X takes it off the list', () => {
    useSettingsStore.getState().updateSettings({ galleryRestoreSkip: ['my_workflows', 'video'] })
    render(<GalleryRestoreSkipSetting />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore my_workflows again' }))
    expect(skip()).toEqual(['video'])
  })
})
