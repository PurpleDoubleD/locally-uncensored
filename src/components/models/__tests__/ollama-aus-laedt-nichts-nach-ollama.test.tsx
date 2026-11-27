/**
 * @vitest-environment jsdom
 *
 * 3.1.4, der Vorfall aus dem W69-Echtlauf (27.11.2026): In einer Testapp war
 * Ollama ausgeschaltet, im Chat-Picker stand aber noch ein Ollama-Modell. Ein
 * eingefuegter Hugging-Face-Link ging durch den Dialog, der kein Ziel nannte,
 * und LU zog die Datei als Pull in Ollama. resolveTextDownloadTarget fragte
 * beim aktiven Ollama-Modell nicht, ob Ollama an ist.
 *
 * Hier genau dieser Ablauf am gerenderten Discover: Ollama aus (vom Nutzer
 * ausgeschaltet), Ollama-Modell im Picker, HF-Link angeboten. Die Zeile ueber
 * der Liste und der Dialog nennen die LU Engine, der Download geht in deren
 * Ordner, und kein Pull startet. Gegenprobe: mit Ollama an nennt beides
 * Ollama.
 *
 * Lauf: node_modules/.bin/vitest run src/components/models/__tests__/ollama-aus-laedt-nichts-nach-ollama.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const MB = 1_048_576
const started = vi.hoisted(() => [] as Array<{ dir: string }>)
const pullModel = vi.hoisted(() => vi.fn(async () => {}))
const TREE = JSON.stringify([{ type: 'file', path: 'nomic-embed-text-v1.5.Q4_K_M.gguf', size: 80 * MB }])

vi.mock('../../../api/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/backend')>()),
  backendCall: vi.fn(async () => []),
  fetchExternal: vi.fn(async () => TREE),
  openExternal: vi.fn(),
  isTauri: () => false,
  isMacOS: () => false,
}))
vi.mock('../../../api/comfyui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/comfyui')>()),
  getSystemVRAM: vi.fn(async () => 24),
  readComfyFolderLists: vi.fn(async () => ({})),
  refreshComfyModels: vi.fn(async () => {}),
}))
vi.mock('../../../api/discover', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/discover')>()),
  resolveHfGgufFiles: vi.fn(async () => null),
  luEngineDownloadDir: vi.fn(async () => '/shared/Models'),
  detectProviderModelPath: vi.fn(async () => '/lmstudio/models'),
  checkDownloadSpace: vi.fn(async () => null),
}))
vi.mock('../../../api/model-download', () => ({
  startPlannedDownload: vi.fn(async (_plan: unknown, dir: string) => { started.push({ dir }) }),
}))
vi.mock('../../../hooks/useModels', () => ({
  useModels: () => ({ pullModel, models: [], fetchModels: async () => {}, setActiveModel: vi.fn(async () => {}) }),
}))
vi.mock('../../../lib/hardware', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/hardware')>()),
  getMaxVramGb: vi.fn(async () => 24),
  getTotalRamGb: vi.fn(async () => 64),
}))
vi.mock('../CivitaiSearchPanel', () => ({ CivitaiSearchPanel: () => null }))
vi.mock('../../chat/LuEngineSwitchBar', () => ({ LuEngineSwitchBar: () => null }))

import { DiscoverModels } from '../DiscoverModels'
import { useModelStore } from '../../../stores/modelStore'
import { useProviderStore } from '../../../stores/providerStore'
import { useUIStore } from '../../../stores/uiStore'
import { useHfLinkStore } from '../../../stores/hfLinkStore'
import { ollamaMayPull, resolveTextDownloadTarget } from '../../../lib/text-download-target'

const OLLAMA_MODEL = 'hf.co/someone/Some-27B-GGUF:Q4_K_M'

function asInTheIncident(ollamaOn: boolean) {
  const p = useProviderStore.getState().providers
  useProviderStore.setState({
    providers: {
      ...p,
      ollama: { ...p.ollama, enabled: ollamaOn, disabledByUser: !ollamaOn },
      openai: { ...p.openai, enabled: true, managed: true, name: 'LU Engine' },
    },
  })
  // Set after the providers: switching Ollama off clears the pick, and the
  // incident is exactly the state in which the pick was still there.
  useModelStore.setState({ activeModel: OLLAMA_MODEL })
  useHfLinkStore.getState().offer({ repo: 'nomic-ai/nomic-embed-text-v1.5-GGUF', file: 'nomic-embed-text-v1.5.Q4_K_M.gguf' }, false)
}

beforeEach(() => {
  started.length = 0
  pullModel.mockClear()
  useUIStore.setState({ discoverTarget: null })
  useHfLinkStore.getState().clear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Ollama switched off in LU: nothing goes into Ollama', () => {
  it('the rule: an Ollama model left in the picker does not make Ollama the target', () => {
    const openai = { enabled: true, managed: true }
    expect(resolveTextDownloadTarget({ activeChatModel: OLLAMA_MODEL, openai, ollamaEnabled: false })).toBe('builtin')
    expect(resolveTextDownloadTarget({ activeChatModel: OLLAMA_MODEL, openai: { enabled: false }, ollamaEnabled: false })).toBe('builtin')
    // Gegenprobe: Ollama on, the picker decides as before.
    expect(resolveTextDownloadTarget({ activeChatModel: OLLAMA_MODEL, openai, ollamaEnabled: true })).toBe('ollama')
  })

  it('the incident: the HF link dialog names the LU Engine and the file goes to its folder, no pull', async () => {
    asInTheIncident(false)
    render(<DiscoverModels category="text" />)
    await waitFor(() => expect(screen.getByTestId('discover-target-name').textContent).toBe('LU Engine'))
    await waitFor(() => expect(screen.getByTestId('hf-link-target').textContent).toBe('LU Engine'))
    const go = screen.getByRole('button', { name: /^Download to LU Engine/ }) as HTMLButtonElement
    await waitFor(() => expect(go.disabled).toBe(false), { timeout: 3000 })
    fireEvent.click(go)
    await waitFor(() => expect(started).toEqual([{ dir: '/shared/Models' }]))
    expect(pullModel).not.toHaveBeenCalled()
  })

  it('Gegenprobe: with Ollama on, the dialog says Ollama before anything starts', async () => {
    asInTheIncident(true)
    render(<DiscoverModels category="text" />)
    await waitFor(() => expect(screen.getByTestId('hf-link-target').textContent).toBe('Ollama'))
    expect(screen.getByRole('button', { name: /^Download to Ollama/ })).toBeTruthy()
    expect(pullModel).not.toHaveBeenCalled()
    expect(started).toEqual([])
  })

  it('the last line: a pull refuses itself while Ollama is off, whichever button asked', () => {
    expect(ollamaMayPull({ enabled: false })).toBe(false)
    expect(ollamaMayPull(undefined)).toBe(false)
    expect(ollamaMayPull({ enabled: true })).toBe(true)
    const hook = readFileSync(resolve(__dirname, '../../../hooks/useModels.ts'), 'utf8')
    const body = hook.slice(hook.indexOf('const pullModel = useCallback('))
    const guard = body.indexOf('if (!ollamaMayPull(useProviderStore.getState().providers.ollama)) throw new Error(OLLAMA_OFF_PULL)')
    expect(guard).toBeGreaterThan(0)
    // Before anything is started or sent.
    expect(guard).toBeLessThan(body.indexOf('startPull(name, controller)'))
  })
})
