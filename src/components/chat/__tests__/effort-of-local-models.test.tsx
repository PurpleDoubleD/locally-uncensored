// @vitest-environment jsdom
/**
 * The effort control of the composer for the chosen LOCAL model, from what its
 * server says to the button a person sees.
 *
 * An Ollama model had no control at all: Qwen 3.8 offered Think on and off,
 * although Ollama takes low, medium and xhigh for it (a Discord moderator,
 * December 2026). And an LU Engine model that does not think offered levels.
 *
 * Run: npx vitest run src/components/chat/__tests__/effort-of-local-models.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const world = vi.hoisted(() => ({ show: {} as unknown, shows: 0, fails: false, props: {} as unknown }))

vi.mock('../VoiceButton', () => ({ VoiceButton: () => null }))
vi.mock('../../../api/backend', async (orig) => ({
  ...((await orig()) as object),
  isTauri: () => true,
  localFetch: async (url: string) => {
    if (url.endsWith('/show')) {
      world.shows += 1
      return world.fails ? new Response('', { status: 500 }) : new Response(JSON.stringify(world.show), { status: 200 })
    }
    if (url.endsWith('/props')) return new Response(JSON.stringify(world.props), { status: 200 })
    return new Response('{}', { status: 404 })
  },
  backendCall: async (cmd: string) => cmd === 'bundled_engine_status'
    ? { running: true, healthy: true, model_path: '/m/Phi-4-mini.gguf' }
    : null,
}))
vi.mock('../../../api/builtin-ensure', async (orig) => ({ ...((await orig()) as object), isManagedBuiltinSlot: () => true }))

import { ChatInput } from '../ChatInput'
import { applyOllamaEffort } from '../../../lib/effort-facts'
import { forgetOllamaEffort } from '../../../lib/ollama-effort'
import { DEFAULT_SETTINGS } from '../../../lib/constants'
import { useModelStore } from '../../../stores/modelStore'
import { useSettingsStore } from '../../../stores/settingsStore'
import type { AIModel } from '../../../types/models'

const ollama = (name: string) => ({ name, model: name, type: 'text', provider: 'ollama', providerName: 'Ollama', size: 0 }) as unknown as AIModel
const engine = (name: string) => ({
  name: `openai::${name}`, model: name, type: 'text', provider: 'openai', providerName: 'LU Engine', size: 0,
  effortLevels: ['low', 'medium', 'high', 'max'], effortLocal: true,
}) as unknown as AIModel
const show = (model: AIModel) => {
  useModelStore.setState({ models: [model], activeModel: model.name })
  render(<ChatInput onSend={() => {}} onStop={() => {}} isGenerating={false} />)
}
const button = () => screen.queryByTestId('effort-toggle')
const greyed = () => screen.queryByTestId('effort-toggle-unsupported')

beforeEach(() => {
  forgetOllamaEffort()
  world.shows = 0
  world.fails = false
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, thinkingEnabled: true } })
})
afterEach(cleanup)

describe('an Ollama model', () => {
  it('Qwen 3.8 gets Low, Medium and Max beside Think, and back to Default', async () => {
    world.show = { capabilities: ['thinking'], thinking: { values: [false, 'low', 'medium', 'xhigh'], default: 'medium' } }
    show(ollama('qwen3.8:latest'))
    await waitFor(() => expect(button()?.textContent).toBe('Default'))
    const seen: string[] = []
    for (let i = 0; i < 4; i++) { fireEvent.click(button()!); seen.push(button()!.textContent!) }
    expect(seen).toEqual(['Low', 'Medium', 'Max', 'Default'])
  })

  it('one with on and off only shows the greyed control and says so', async () => {
    world.show = { capabilities: ['thinking'], thinking: { values: [false, true], default: true } }
    show(ollama('gemma4:e2b'))
    await waitFor(() => expect(greyed()).not.toBeNull())
    expect(greyed()!.getAttribute('title')).toContain('This model only has thinking on or off in Ollama.')
    expect(button()).toBeNull()
  })

  it('no answer from Ollama claims nothing', async () => {
    world.fails = true
    show(ollama('qwen3.8:latest'))
    await waitFor(() => expect(world.shows).toBe(1))
    expect(button()).toBeNull()
    expect(greyed()).toBeNull()
  })

  it('a fresh list keeps what was learned', async () => {
    world.show = { thinking: { values: ['low', 'medium', 'high'], default: 'medium' } }
    show(ollama('gpt-oss:20b'))
    await waitFor(() => expect(button()).not.toBeNull())
    const [row] = applyOllamaEffort([ollama('gpt-oss:20b')])
    expect('effortLevels' in row && row.effortLevels).toEqual(['low', 'medium', 'high'])
  })
})

it('an LU Engine model whose template does not think loses the levels once it runs', async () => {
  world.props = { chat_template: '<|user|>{{ message.content }}<|end|>', chat_template_caps: { reasoning_effort_levels: [] } }
  show(engine('Phi-4-mini'))
  await waitFor(() => expect(button()).toBeNull())
  expect(greyed()!.getAttribute('title')).toContain('This model has no thinking to set a level for.')
})
