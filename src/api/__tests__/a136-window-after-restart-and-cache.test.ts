/**
 * @vitest-environment jsdom
 *
 * A136, points 5 to 7 (LU 3.1.7).
 *
 * 5. After an app restart a chat that fit was compacted at its first turn.
 *    The LU Engine's window was taken from the model listing, which holds the
 *    -c the engine had when the list was read. The engine starts again with
 *    another one (agent raise, a pick in the header), the listing does not.
 *    Measured on the Mac on 11.12.2026: engine at 65536, the request built
 *    against 6553, 80 percent of a stale 8192.
 * 6. The context list ended at 128K for a model whose file says 1M: it was
 *    built before the first model listing, read a ceiling of 0 and kept it.
 * 7. Switching between Chat and Agent on Ollama sent 16K and 32K in turn, and
 *    Ollama loaded the model again each time, with the whole cache gone.
 *
 * Run: npx vitest run src/api/__tests__/a136-window-after-restart-and-cache.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const engine = { running: true, ctx: 65536 }
let listing: Array<{ name: string; path: string; size: number; ctx_train?: number | null }> = []

vi.mock('../backend', async () => {
  const actual = await vi.importActual<typeof import('../backend')>('../backend')
  return {
    ...actual,
    isTauri: () => true,
    backendCall: vi.fn(async (cmd: string) => {
      if (cmd === 'bundled_engine_status') return { running: engine.running, ctx: engine.running ? engine.ctx : null }
      if (cmd === 'list_bundled_models') return { dir: '/m', models: listing }
      return null
    }),
    localFetch: vi.fn(async (url: string) => {
      if (String(url).endsWith('/api/show')) {
        return new Response(JSON.stringify({ model_info: { 'general.context_length': 131072 } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }),
    ollamaUrl: (p: string) => `http://localhost:11434/api${p.startsWith('/') ? p : '/' + p}`,
  }
})

import { OpenAIProvider, __clearContextCatalogForTests } from '../providers/openai-provider'
import { bundledCtxTrain, listBundledModels } from '../engine'
import { forgetSentWindows, ollamaNumCtx } from '../ollama'
import { formatContextWindow } from '../../lib/formatters'
import { useSettingsStore } from '../../stores/settingsStore'
import type { ProviderConfig } from '../providers/types'

const MANAGED: ProviderConfig = {
  id: 'openai', name: 'LU Engine', enabled: true, baseUrl: 'http://127.0.0.1:8127/v1', apiKey: '', isLocal: true, managed: true,
}

function engineProvider(): OpenAIProvider {
  const p = new OpenAIProvider(MANAGED)
  // What the listing remembered while the engine ran at 8K.
  ;(p as unknown as { rememberCatalog: (m: { id: string; context_length: number }) => void })
    .rememberCatalog({ id: 'qwen4-35b', context_length: 8192 })
  return p
}

beforeEach(() => {
  __clearContextCatalogForTests()
  forgetSentWindows()
  engine.running = true
  engine.ctx = 65536
  listing = []
  const s = useSettingsStore.getState()
  s.updateSettings({ contextWindowOverride: 0, builtinEngine: { ...s.settings.builtinEngine, ctx: 8192, ctxChosen: false } })
})

describe('A136 (5): the LU Engine window is the running one, not the one of the listing', () => {
  it('reads 65536 from the running engine although the listing said 8192', async () => {
    expect(await engineProvider().getContextLength('qwen4-35b')).toBe(65536)
  })

  it('follows a restart of the engine with another window at once', async () => {
    const p = engineProvider()
    expect(await p.getContextLength('qwen4-35b')).toBe(65536)
    engine.ctx = 131072
    expect(await p.getContextLength('qwen4-35b')).toBe(131072)
  })

  it('with the engine down, takes the window the user chose for the next start', async () => {
    engine.running = false
    const s = useSettingsStore.getState()
    s.updateSettings({ builtinEngine: { ...s.settings.builtinEngine, ctx: 131072, ctxChosen: true } })
    expect(await engineProvider().getContextLength('qwen4-35b')).toBe(131072)
  })

  it('with the engine down and nothing chosen, never falls back to the stale 8192', async () => {
    engine.running = false
    expect(await engineProvider().getContextLength('qwen4-35b')).not.toBe(8192)
  })
})

describe('A136 (6): the ceiling from the file reaches the context list', () => {
  it('asks the list again when the listing brings a ceiling, and not when nothing changed', async () => {
    const seen = vi.fn()
    window.addEventListener('lu-context-reloaded', seen)
    listing = [{ name: 'qwen4-35b', path: '/m/qwen4-35b-00001-of-00003.gguf', size: 1, ctx_train: 1048576 }]
    await listBundledModels()
    expect(bundledCtxTrain('openai::qwen4-35b')).toBe(1048576)
    expect(seen).toHaveBeenCalledTimes(1)
    await listBundledModels()
    expect(seen).toHaveBeenCalledTimes(1)
    window.removeEventListener('lu-context-reloaded', seen)
  })

  it('names a million tokens 1M, not 1024K', () => {
    expect(formatContextWindow(1048576)).toBe('1M')
    expect(formatContextWindow(131072)).toBe('128K')
    expect(formatContextWindow(262144)).toBe('256K')
  })
})

describe('A136 (7): Chat after Agent keeps the Ollama window it is loaded with', () => {
  it('sends the agent window to a chat turn after an agent turn', async () => {
    const agent = await ollamaNumCtx('qwen3:8b', 'agent')
    const chat = await ollamaNumCtx('qwen3:8b', 'chat')
    expect(agent).toBeGreaterThan(16384)
    expect(chat).toBe(agent)
  })

  it('still sends the chat window to a model nobody sent anything yet', async () => {
    expect(await ollamaNumCtx('qwen3:8b', 'chat')).toBe(16384)
  })
})
