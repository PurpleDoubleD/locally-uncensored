// @vitest-environment jsdom
/**
 * The card "Run this command?" takes the focus when it appears, so Enter says
 * yes. With a shell beside the conversation (the right panel, 4.0.0) someone
 * may be typing at that moment, and the Enter meant for their shell would have
 * run the agent's command.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { CodexConfirmDialog } from '../CodexConfirmDialog'
import { useCodexConfirmStore } from '../../../stores/codexConfirmStore'

Element.prototype.scrollIntoView = () => {}
const ask = () => act(() => useCodexConfirmStore.setState({ pending: { toolName: 'shell_execute', command: 'npm test', args: { command: 'npm test' }, cloudReason: false } }))
const focused = () => document.activeElement?.textContent?.trim() || document.activeElement?.getAttribute('aria-label')

beforeEach(() => {
  useCodexConfirmStore.setState({ pending: null })
  render(
    <>
      <textarea aria-label="Message" data-lu-composer />
      <CodexConfirmDialog />
      <div data-testid="panel-frame"><textarea aria-label="Shell" /><button>cart.ts</button></div>
      <button data-testid="panel-toggle">Switch</button>
    </>,
  )
})
afterEach(cleanup)

describe('the command card and the keys', () => {
  it('takes them when nobody types, also out of the empty message field', () => {
    screen.getByLabelText('Message').focus()
    ask()
    expect(focused()).toMatch(/^Run/)
  })

  it.each(['Shell', 'cart.ts', 'Switch'])('leaves them in the right panel and on its switch: %s', (name) => {
    const at = name === 'Shell' ? screen.getByLabelText(name) : screen.getByText(name)
    at.focus()
    ask()
    expect(screen.getByText('Run this command?')).toBeTruthy()
    expect(document.activeElement).toBe(at)
  })

  it('leaves them in a message that is being written', () => {
    const field = screen.getByLabelText('Message') as HTMLTextAreaElement
    field.value = 'and also the t'
    field.focus()
    ask()
    expect(document.activeElement).toBe(field)
  })
})
