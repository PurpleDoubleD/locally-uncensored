// @vitest-environment jsdom
/**
 * 3.1.7: the LU Cloud credits left on the phone, in Chat and Agent (one composer, ChatPage). The figure sits at
 * the end of the settings button under the field, where the state of the chat is (prompt v2), and is never cut
 * off by a long model name. Red when short. Empty: a warning chip above the field, the one place prompt v2 keeps
 * for a warning that wants a tap, leading to the account page.
 *
 * Run: npx vitest run src/mobile/ui/__tests__/composer-credits.dom.test.tsx
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Composer } from '../Composer'

afterEach(cleanup)

const ROOT = join(__dirname, '..', '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

function renderWith(trail?: string, trailTone?: 'default' | 'warn') {
  render(
    <Composer
      value=""
      onChange={() => {}}
      onSend={() => {}}
      tune={{ summary: <b>Kimi K3</b>, label: 'Chat settings', onPress: () => {}, testid: 'm-chat-options', trail, trailTone }}
    />,
  )
}

describe('the credits at the end of the settings button', () => {
  it('shows the figure inside the button, after the summary', () => {
    renderWith('1.2M left')
    const button = screen.getByTestId('m-chat-options')
    const trail = screen.getByTestId('m-chat-options-credits')
    expect(button.contains(trail)).toBe(true)
    expect(trail.textContent).toBe('1.2M left')
    expect(trail.previousElementSibling?.className).toBe('m-composer-tune-text')
    expect(trail.getAttribute('data-m-tone')).toBeNull()
  })

  it('warn tone when short or empty', () => {
    renderWith('No credits', 'warn')
    expect(screen.getByTestId('m-chat-options-credits').getAttribute('data-m-tone')).toBe('warn')
  })

  it('nothing at all without a figure (local model, own provider, signed out)', () => {
    renderWith(undefined)
    expect(screen.queryByTestId('m-chat-options-credits')).toBeNull()
  })

  it('the trail never shrinks or wraps, the summary gives way instead', () => {
    const css = read('styles/components.css')
    const rule = css.slice(css.indexOf('.m-composer-tune-trail {'), css.indexOf('}', css.indexOf('.m-composer-tune-trail {')))
    expect(rule).toMatch(/flex: none/)
    expect(rule).toMatch(/white-space: nowrap/)
    expect(rule).toMatch(/tabular-nums/)
  })
})

describe('ChatPage wires it for Chat and Agent', () => {
  const page = read('screens/chat/ChatPage.tsx')

  it('reads the same figure as the desktop strip', () => {
    expect(page).toContain("import { useComposerCredits } from '../../../hooks/useComposerCredits'")
    expect(page).toMatch(/trail: credits \?/)
    expect(page).toMatch(/trailTone: credits && credits\.tone !== 'normal' \? 'warn' : 'default'/)
  })

  it('empty: a warning chip with the way to the account page', () => {
    const at = page.indexOf('m-chat-credits-empty')
    expect(at).toBeGreaterThan(-1)
    const chip = page.slice(page.lastIndexOf('<Chip', at), at)
    expect(chip).toMatch(/tone="warn"/)
    expect(chip).toMatch(/nav\.push\('\/settings\/account'\)/)
  })
})
