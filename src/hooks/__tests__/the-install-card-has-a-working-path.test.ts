/**
 * @vitest-environment jsdom
 *
 * Review B1, second half: the Docs button now always opens the RAG panel, and
 * the panel's install card is the only thing in the app that can give a user an
 * embedding lane from inside a chat. That card therefore has to work on every
 * box it can be reached from.
 *
 * It did not. `pullEmbeddingModel` sent everyone who is not on the managed
 * built-in engine to `ollama pull`. On a box with LM Studio, a plain
 * openai-compat backend, or nothing but LU Cloud, there is no Ollama to pull
 * from, so the card spun and changed nothing. The bundled GGUF is the lane
 * api/rag.ts would take there anyway, so that is where the install goes.
 *
 * Run: npx vitest run src/hooks/__tests__/the-install-card-has-a-working-path.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

let managed = false
let ollamaUp = true
const installBundled = vi.fn(async () => {})
const pullTauri = vi.fn(() => ({ promise: Promise.resolve(), cancel: () => {} }))

vi.mock('../../api/engine', () => ({
  isManagedBuiltinActive: () => managed,
}))
vi.mock('../../api/embed-availability', () => ({
  builtinEmbedReady: async () => false,
  embeddingBackendReady: async () => false,
  EMBED_PROBE_TIMEOUT_MS: 3000,
}))
vi.mock('../../api/embed-install', () => ({
  installBundledEmbedModel: (...a: unknown[]) => installBundled(...(a as [])),
}))
const connectionArgs: (number | undefined)[] = []
vi.mock('../../api/ollama', () => ({
  checkConnection: async (timeoutMs?: number) => {
    connectionArgs.push(timeoutMs)
    return ollamaUp
  },
  getModelContext: async () => 8192,
  pullModelTauri: (...a: unknown[]) => pullTauri(...(a as [])),
}))
vi.mock('../../api/rag', () => ({
  indexDocument: async () => ({ chunks: [] }),
  retrieveContext: async () => ({ context: { chunks: [] }, scoredChunks: [] }),
}))

import { useRAG } from '../useRAG'
import { useRAGStore } from '../../stores/ragStore'

beforeEach(() => {
  managed = false
  ollamaUp = true
  installBundled.mockClear()
  pullTauri.mockClear()
  connectionArgs.length = 0
})

async function install() {
  const { result } = renderHook(() => useRAG('conv-1'))
  let failed: string | null = 'not asked'
  await act(async () => {
    failed = await result.current.pullEmbeddingModel()
  })
  return failed
}

describe('the install card reaches a real shop from wherever it was opened', () => {
  it('built-in engine: the bundled GGUF, as before', async () => {
    managed = true
    expect(await install()).toBeNull()
    expect(installBundled).toHaveBeenCalledTimes(1)
    expect(pullTauri).not.toHaveBeenCalled()
  })

  it('no Ollama reachable: the bundled GGUF instead of a pull that cannot start (B1)', async () => {
    managed = false
    ollamaUp = false
    expect(await install()).toBeNull()
    expect(installBundled).toHaveBeenCalledTimes(1)
    expect(pullTauri).not.toHaveBeenCalled()
  })

  it('the reachability question carries a short budget, not the 5 minute default', async () => {
    // Review point 3: the install button sat on the same unbounded probe, so a
    // dead LAN host froze the card for five minutes before it did anything.
    managed = false
    ollamaUp = true
    await install()
    expect(connectionArgs).toEqual([3000])
  })

  it('Ollama running: still `ollama pull`, because that is the lane rag.ts would use', async () => {
    // Negative control: the new fallback must not hijack the case that worked.
    managed = false
    ollamaUp = true
    expect(await install()).toBeNull()
    expect(pullTauri).toHaveBeenCalledTimes(1)
    expect(installBundled).not.toHaveBeenCalled()
  })

  it('one that fails says why, and the file that waits is kept', async () => {
    managed = true
    installBundled.mockRejectedValueOnce(new Error('disk full'))
    const file = new File(['x'], 'a.txt')
    useRAGStore.setState({ embeddingQueuedFiles: [file] })
    const { result } = renderHook(() => useRAG('conv-1'))
    let failed: string | null = null
    await act(async () => { failed = await result.current.installEmbeddingAndDrainQueue() })
    expect(failed).toBe('disk full')
    expect(useRAGStore.getState().embeddingQueuedFiles).toEqual([file])
    useRAGStore.setState({ embeddingQueuedFiles: [] })
  })
})
