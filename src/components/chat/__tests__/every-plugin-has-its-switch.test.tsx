/**
 * @vitest-environment jsdom
 *
 * 3.1.0, David 16.11.2026: every plugin under Plugins gets the switch Neurons
 * has, at the far right of its row, in Chat, Agent and Code. Off closes the
 * row; on opens what the plugin had in its dropdown right under it. What a
 * user had switched on before stays on: the switches read the same fields
 * the old dropdowns wrote, nothing is migrated away.
 *
 * Run: npx vitest run src/components/chat/__tests__/every-plugin-has-its-switch.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('../../../api/backend', async (orig) => ({ ...(await orig<typeof import('../../../api/backend')>()), isTauri: () => true }))

import { PluginsDropdown, PERSONA_NO_CHAT_REASON, GROUP_NO_CHAT_REASON, cavemanLevelOf } from '../PluginsDropdown'
import { useSettingsStore } from '../../../stores/settingsStore'
import { useChatStore } from '../../../stores/chatStore'
import { useModelStore } from '../../../stores/modelStore'
import { useNeuronWindow } from '../../../stores/neuronWindowStore'
import { BUILT_IN_PERSONAS, DEFAULT_SETTINGS } from '../../../lib/constants'
import type { AIModel } from '../../../types/models'

const SURFACES: { name: string; props: { openUpward?: boolean; iconOnly?: boolean; agentTools?: boolean } }[] = [
  { name: 'Chat', props: { openUpward: true } },
  { name: 'Agent', props: { openUpward: true, agentTools: true } },
  { name: 'Code', props: { iconOnly: true, agentTools: true } },
]

const textModel = (name: string): AIModel => ({ name, type: 'text' } as AIModel)

let convId = ''
beforeEach(() => {
  localStorage.clear()
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appMode: 'local' }, personas: [...BUILT_IN_PERSONAS] })
  useModelStore.setState({ models: [textModel('walt'), textModel('baron')], activeModel: 'walt' })
  useChatStore.setState({ conversations: [], activeConversationId: null })
  convId = useChatStore.getState().createConversation('walt', '')
  useChatStore.getState().setActiveConversation(convId)
  useNeuronWindow.setState({ open: false, collapsed: false, pos: null })
})
afterEach(() => cleanup())

const openMenu = (props: object = { openUpward: true }) => {
  const r = render(<PluginsDropdown {...props} />)
  fireEvent.click(screen.getByRole('button', { name: /Plugins/ }))
  return r
}
const row = (id: string) => screen.getByTestId(`plugins-${id}`)
const switchOf = (id: string) => screen.getByTestId(`plugins-${id}-switch`)
const body = (id: string) => screen.queryByTestId(`plugins-${id}-body`)
const conversation = () => useChatStore.getState().conversations.find((c) => c.id === convId)!

describe('every plugin row has the switch at its right end', () => {
  for (const s of SURFACES) {
    it(`${s.name}: every row, one look, all closed while off`, async () => {
      openMenu(s.props)
      const ids = ['neurons', 'caveman', 'persona', 'group', ...(s.props.agentTools ? ['rea'] : [])]
      if (s.props.agentTools) await screen.findByTestId('plugins-rea')
      const looks = new Set<string>()
      for (const id of ids) {
        const sw = switchOf(id)
        // The switch is the last control of the row's head, at the right.
        expect(sw.parentElement!.lastElementChild).toBe(sw)
        expect(sw.getAttribute('aria-pressed')).toBe('false')
        looks.add(sw.className)
        expect(body(id), `${id} is closed while off`).toBeNull()
      }
      expect(looks.size, 'every switch looks the same').toBe(1)
    })
  }

  it('the rows are parted by hairlines, not boxed', () => {
    openMenu()
    const list = row('caveman').parentElement!
    expect(list.className).toContain('divide-y')
    for (const id of ['neurons', 'caveman', 'persona', 'group']) {
      expect(row(id).className).not.toMatch(/\bborder\b|rounded|shadow/)
    }
  })

  it('Caveman: on opens the levels, a level is kept, off closes and remembers it', () => {
    openMenu()
    fireEvent.click(switchOf('caveman'))
    expect(useSettingsStore.getState().settings.cavemanMode).toBe('lite')
    expect(body('caveman')).not.toBeNull()
    fireEvent.click(screen.getByTestId('plugins-caveman-ultra'))
    expect(useSettingsStore.getState().settings.cavemanMode).toBe('ultra')
    fireEvent.click(switchOf('caveman'))
    expect(useSettingsStore.getState().settings.cavemanMode).toBe('off')
    expect(body('caveman')).toBeNull()
    fireEvent.click(switchOf('caveman'))
    expect(useSettingsStore.getState().settings.cavemanMode).toBe('ultra')
  })

  it('Persona: on is THIS chat on, the list opens under it and picks', () => {
    openMenu()
    fireEvent.click(switchOf('persona'))
    expect(conversation().personaEnabled).toBe(true)
    const list = body('persona')!
    const pick = BUILT_IN_PERSONAS.find((p) => p.id !== 'unrestricted')!
    fireEvent.click(within(list).getByRole('button', { name: pick.name }))
    expect(useSettingsStore.getState().activePersonaId).toBe(pick.id)
    fireEvent.click(switchOf('persona'))
    expect(conversation().personaEnabled).toBe(false)
    expect(body('persona')).toBeNull()
  })

  it('Persona and Group chat without an open chat: grey, the reason on the switch, the row one line', () => {
    useChatStore.setState({ activeConversationId: null })
    openMenu()
    for (const [id, why] of [['persona', PERSONA_NO_CHAT_REASON], ['group', GROUP_NO_CHAT_REASON]]) {
      const sw = switchOf(id) as HTMLButtonElement
      expect(sw.disabled).toBe(true)
      expect(sw.title).toBe(why)
      expect(screen.queryByTestId(`plugins-${id}-reason`)).toBeNull()
    }
  })

  it('Group chat: on opens the list, off ends the group', () => {
    openMenu()
    fireEvent.click(switchOf('group'))
    expect(screen.getAllByTestId('group-participant')).toHaveLength(2)
    for (const m of ['walt', 'baron']) fireEvent.click(within(body('group')!).getByRole('button', { name: m }))
    expect(conversation().groupModels).toEqual(['walt', 'baron'])
    fireEvent.click(switchOf('group'))
    expect(conversation().groupModels ?? []).toEqual([])
    expect(body('group')).toBeNull()
  })

  it('Group chat switched on with nobody picked is off again after the menu closed', () => {
    openMenu()
    fireEvent.click(switchOf('group'))
    expect(switchOf('group').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /Plugins/ }))
    fireEvent.click(screen.getByRole('button', { name: /Plugins/ }))
    expect(switchOf('group').getAttribute('aria-pressed')).toBe('false')
  })

  it('Neurons and REA open their lines under the row while on', async () => {
    useSettingsStore.getState().updateSettings({ neuronsPluginEnabled: true, reaPluginEnabled: true })
    openMenu({ openUpward: true, agentTools: true })
    expect(within(body('neurons')!).getByTestId('plugins-neurons-open')).toBeTruthy()
    await screen.findByTestId('plugins-rea')
    expect(switchOf('rea').getAttribute('aria-pressed')).toBe('true')
  })
})

describe('what users had on stays on (no migration loses anything)', () => {
  it('a stored Caveman level, a persona on in a chat, a group, Neurons and REA all show on', async () => {
    useSettingsStore.getState().updateSettings({ cavemanMode: 'full', neuronsPluginEnabled: true, reaPluginEnabled: true })
    useChatStore.getState().setConversationPersonaEnabled(convId, true)
    useChatStore.getState().setGroupModels(convId, ['walt', 'baron'])
    const before = JSON.stringify({ s: useSettingsStore.getState().settings, c: conversation() })
    openMenu({ openUpward: true, agentTools: true })
    await screen.findByTestId('plugins-rea')
    for (const id of ['caveman', 'persona', 'group', 'neurons', 'rea']) {
      expect(switchOf(id).getAttribute('aria-pressed'), id).toBe('true')
    }
    expect(screen.getByTestId('plugins-caveman-full').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByTestId('group-order-row')).toHaveLength(2)
    // Opening the menu wrote nothing.
    expect(JSON.stringify({ s: useSettingsStore.getState().settings, c: conversation() })).toBe(before)
  })

  it('the Caveman level reads defensively', () => {
    expect(cavemanLevelOf('full', undefined)).toBe('full')
    expect(cavemanLevelOf('off', 'ultra')).toBe('ultra')
    expect(cavemanLevelOf('off', 'loud')).toBe('lite')
    expect(cavemanLevelOf(undefined, undefined)).toBe('lite')
  })
})

// 3.1.9, David 21.12.2026: no notification dots. The blue dot of 3.1.0 that
// pointed at Neurons is gone from the button and from the row.
describe('no notification dot', () => {
  for (const s of SURFACES) {
    it(`${s.name}: neither on the button nor in the menu`, () => {
      render(<PluginsDropdown {...s.props} />)
      expect(screen.queryByTestId('plugins-hint')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /Plugins/ }))
      expect(within(row('neurons')).queryByTestId('plugins-neurons-hint')).toBeNull()
      fireEvent.click(switchOf('neurons'))
      expect(useNeuronWindow.getState().open).toBe(true)
    })
  }
})
