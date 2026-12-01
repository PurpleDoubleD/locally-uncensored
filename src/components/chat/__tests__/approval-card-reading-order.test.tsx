// @vitest-environment jsdom
/**
 * The approval question is read before it is answered: with the keyboard or
 * a screen reader the question, the details, the list of settings, the risk
 * line and the warning about foreign content come first, Accept and Decline
 * last. 3cb808904 had put the buttons on the title line and so in front of
 * everything they decide about.
 *
 * Run: npx vitest run src/components/chat/__tests__/approval-card-reading-order.test.tsx
 */
import { createElement } from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { SettingChangeAsk } from '../SettingChangeCard'
import type { SettingChangeRequest } from '../../../stores/settingsConfirmStore'

afterEach(cleanup)

const base: SettingChangeRequest = { id: 'r1', conversationId: 'c', key: 'k', label: 'L', from: 'a', to: 'b' }

/** The marked parts of the card in document order. */
function order(): string[] {
  const card = document.querySelector('[data-testid="setting-change-ask"]')!
  const marks = ['setting-change-title', 'setting-change-details', 'setting-change-items', 'setting-change-risk', 'setting-change-taint', 'setting-change-accept', 'setting-change-decline']
  return [...card.querySelectorAll('[data-testid]')]
    .map((el) => el.getAttribute('data-testid')!)
    .filter((id) => marks.includes(id))
}

/** Where the keyboard goes, in order, inside the card. */
function tabStops(): string[] {
  const card = document.querySelector('[data-testid="setting-change-ask"]')!
  return [...card.querySelectorAll('button, input, [tabindex]')].map((el) => el.getAttribute('data-testid') ?? el.tagName)
}

describe('the approval card reads before it asks', () => {
  it('an action: question, details, risk line, warning, then the buttons', () => {
    render(createElement(SettingChangeAsk, {
      req: {
        ...base, risk: 'strong', riskNote: 'Opens a port on this computer.', taintedBy: 'a web page',
        action: { title: 'Start the local API', details: ['On this computer only.', 'Programs with the token can use your models.'] },
      },
    }))
    expect(order()).toEqual(['setting-change-title', 'setting-change-details', 'setting-change-risk', 'setting-change-taint', 'setting-change-accept', 'setting-change-decline'])
    expect(tabStops()).toEqual(['setting-change-accept', 'setting-change-decline'])
  })

  it('several settings: the list and its boxes come before Accept', () => {
    render(createElement(SettingChangeAsk, {
      req: {
        ...base, taintedBy: 'a file',
        items: [
          { key: 'a', label: 'A', from: '1', to: '2' },
          { key: 'b', label: 'B', from: '3', to: '4' },
        ],
      } as SettingChangeRequest,
    }))
    expect(order()).toEqual(['setting-change-title', 'setting-change-items', 'setting-change-taint', 'setting-change-accept', 'setting-change-decline'])
    expect(tabStops()).toEqual(['setting-change-item-a', 'setting-change-item-b', 'setting-change-accept', 'setting-change-decline'])
  })
})
