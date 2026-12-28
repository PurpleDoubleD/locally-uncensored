// @vitest-environment jsdom
/**
 * W50 / W70 (3.1.4, Discord 20.11. and 25.11.2026):
 *  - W70: a beginners' guide was asked for; the handbook on
 *    locallyuncensored.com is that guide and nobody found it. The empty chat
 *    points at it until the first message, Settings → Onboarding always.
 *  - W50: "from one picture to a trained character". Character, Train new,
 *    offers a short tour while no photo is in: Animate the picture, take
 *    frames of the clip ("Use frames for a character"), train, use. Step 1
 *    starts Animate with a prompt for a slow turn.
 * The handbook pages themselves are not touched.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/einsteiger-handbuch-und-figur-fuehrung.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { readEnglishSource } from '../../../../test-support/english-source'
import { resolve } from 'node:path'

const h = vi.hoisted(() => ({ opened: [] as string[], mac: false }))
vi.mock('../../../../api/backend', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  openExternal: vi.fn(async (url: string) => { h.opened.push(url) }),
}))
vi.mock('../../../../api/mlx-image', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  isMlxImageHost: () => h.mac,
}))
vi.mock('../../../../lib/render/describe-train-photos', () => ({
  describeAvailability: vi.fn(async () => ({ available: false, hint: '' })),
  describeTrainPhoto: vi.fn(async () => null),
}))
vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({ generate: vi.fn(), cancel: vi.fn(), quota: null, connected: true, modelsLoaded: true }),
}))
vi.mock('../../../chat/VoiceButton', () => ({ VoiceButton: () => null }))

import { TrainSetBoard } from '../Stage'
import { HubEmpty } from '../hub/HubEmpty'
import { HubNewCharacter } from '../hub/HubNewCharacter'
import { TOUR_ANIMATE_PROMPT, TOUR_STEPS } from '../CharacterTour'
import { useCreateStore, type MediaRef } from '../../../../stores/createStore'
import { ChatView } from '../../../chat/ChatView'
import { useChatStore } from '../../../../stores/chatStore'
import { useCompareStore } from '../../../../stores/compareStore'
import { useModelStore } from '../../../../stores/modelStore'
import { useUIStore } from '../../../../stores/uiStore'
import { HANDBOOK_START, handbookUrl } from '../../../../lib/howto'

const photo = (name: string): MediaRef => ({ name, url: `blob:${name}`, blob: new Blob([name], { type: 'image/png' }) } as MediaRef)

beforeEach(() => {
  h.opened = []
  h.mac = false
  useCreateStore.setState({
    backend: 'cloud', characterTab: 'train', isGenerating: false, trainImages: [], trainCaptions: {},
    trainKind: 'character', prompt: '', videoModelList: [],
  } as never)
  useCreateStore.getState().setIntent('character')
})
afterEach(() => cleanup())

describe('W50: from one picture to a trained character', () => {
  it('the board offers the tour while no photo is in, the tour names the four steps', () => {
    render(<TrainSetBoard />)
    fireEvent.click(screen.getByRole('button', { name: 'Only one picture? From one picture to a trained character' }))
    const tour = screen.getByTestId('character-tour')
    const items = within(tour).getAllByRole('listitem')
    expect(items).toHaveLength(4)
    TOUR_STEPS.forEach((step, i) => expect(items[i].textContent).toContain(`${i + 1}${step.title}`))
    expect(tour.textContent).toContain('Use frames for a character')
    fireEvent.click(within(tour).getByRole('button', { name: /Read the full guide/ }))
    expect(h.opened).toEqual(['https://locallyuncensored.com/guide/character-studio/#photos'])
  })

  it('step 1 opens Animate with the prompt for a slow turn, nothing runs', () => {
    render(<TrainSetBoard />)
    fireEvent.click(screen.getByRole('button', { name: /Only one picture/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Start with step 1' }))
    expect(useCreateStore.getState().intent()).toBe('animate')
    expect(useCreateStore.getState().prompt).toBe(TOUR_ANIMATE_PROMPT)
    expect(useCreateStore.getState().isGenerating).toBe(false)
  })

  it('the compact board of the Character area has it too', () => {
    render(<TrainSetBoard compact />)
    expect(screen.getByRole('button', { name: /Only one picture/ })).toBeTruthy()
  })

  it('New character offers it where the photos are chosen; the empty Character area keeps its one button', () => {
    render(<HubNewCharacter onBack={() => {}} onSaved={() => {}} onOpenGallery={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /Only one picture/ }))
    expect(screen.getByTestId('character-tour')).toBeTruthy()
    cleanup()
    render(<HubEmpty onCreate={() => {}} />)
    expect(screen.queryByRole('button', { name: /Only one picture/ })).toBeNull()
  })

  it('not once photos are in, and not for a style set', () => {
    useCreateStore.setState({ trainImages: [photo('a.png')] } as never)
    render(<TrainSetBoard />)
    expect(screen.queryByRole('button', { name: /Only one picture/ })).toBeNull()
    cleanup()
    useCreateStore.setState({ trainImages: [], backend: 'local', trainKind: 'style' } as never)
    render(<TrainSetBoard />)
    expect(screen.queryByRole('button', { name: /Only one picture/ })).toBeNull()
  })

  it('a Mac without a video model gets the steps, but no button into Animate', () => {
    h.mac = true
    useCreateStore.setState({ backend: 'local', videoModelList: [] } as never)
    render(<TrainSetBoard />)
    fireEvent.click(screen.getByRole('button', { name: /Only one picture/ }))
    expect(screen.queryByRole('button', { name: 'Start with step 1' })).toBeNull()
  })
})

describe('W70: the handbook', () => {
  const chat = (messages: number) => ({
    id: 'c', title: 'New Chat', messages: Array.from({ length: messages }, (_, i) => ({ id: `m${i}`, role: 'user', content: 'hi', timestamp: 1 })),
    model: 'test-model', systemPrompt: '', mode: 'lu', createdAt: 1, updatedAt: 1,
  })
  beforeEach(() => {
    useCompareStore.setState({ isComparing: false })
    useModelStore.setState({ activeModel: 'test-model', models: [{ name: 'test-model' } as never] })
    useUIStore.setState({ sidebarOpen: true })
  })

  it('the empty chat points at the handbook until the first message', () => {
    useChatStore.setState({ conversations: [chat(0)] as never, activeConversationId: 'c' })
    render(createElement(ChatView))
    fireEvent.click(screen.getByTestId('chat-handbook'))
    expect(h.opened).toEqual([handbookUrl(HANDBOOK_START)])
    expect(h.opened[0]).toBe('https://locallyuncensored.com/guide/beginners/')
    cleanup()
    useChatStore.setState({ conversations: [chat(0), { ...chat(2), id: 'd' }] as never, activeConversationId: 'c' })
    render(createElement(ChatView))
    expect(screen.queryByTestId('chat-handbook')).toBeNull()
  })

  it('Settings, Onboarding has Open handbook next to Re-run onboarding', () => {
    const src = readEnglishSource(resolve(__dirname, '../../../settings/SettingsPage.tsx'))
    const section = src.slice(src.indexOf('<Section title="Setup and handbook">'), src.indexOf('<Section title="Reset">'))
    expect(section).toContain('Re-run onboarding')
    expect(section).toMatch(/onClick=\{\(\) => \{ void openExternal\(handbookUrl\(HANDBOOK_START\)\) \}\}[\s\S]*Open handbook/)
  })
})
