// @vitest-environment jsdom
/**
 * Inside the terminal of the right panel the Ctrl keys belong to the shell.
 * One does not: the key that folds the panel the shell stands in, or the way
 * out of it would be the mouse alone (4.0.0).
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useKeyboardShortcuts } from '../useKeyboardShortcuts'
import { useCodexStore } from '../../stores/codexStore'
import { useSidePanelStore } from '../../stores/sidePanelStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useUIStore } from '../../stores/uiStore'

function App() {
  useKeyboardShortcuts()
  return <div className="xterm"><textarea aria-label="shell" /></div>
}
const open = () => useSidePanelStore.getState().open.code
const press = (key: string, mod: object) => fireEvent.keyDown(screen.getByLabelText('shell'), { key, ...mod })

beforeEach(() => {
  useUIStore.setState({ viewportWidth: 1400, currentView: 'chat' })
  useCodexStore.setState({ chatMode: 'codex' })
  useSidePanelStore.setState({ open: { code: true, chat: false }, mounted: { surface: 'code', files: true, filled: true } })
  render(<App />)
})
afterEach(cleanup)

it('Ctrl+J folds the panel from inside the shell', () => {
  press('j', { ctrlKey: true })
  expect(open()).toBe(false)
})

it('every other Ctrl key stays with the shell', () => {
  const theme = useSettingsStore.getState().settings.theme
  for (const key of ['k', 'n', 'l', 'e', '/', ',']) expect(press(key, { ctrlKey: true }), key).toBe(true)
  press('D', { ctrlKey: true, shiftKey: true })
  expect(useSettingsStore.getState().settings.theme).toBe(theme)
  expect(open()).toBe(true)
})

it('Command never reaches a shell, so it is always the app\'s', () => {
  press('j', { metaKey: true })
  expect(open()).toBe(false)
})
