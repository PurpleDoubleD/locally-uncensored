// @vitest-environment jsdom
/**
 * The install offer of the Documents page (check of the right panel, 4.0.0).
 * A failed install took the offer away without a word, and the offer named the
 * size of the Ollama model (274 MB) where the file of the LU Engine (84 MB)
 * was fetched.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

let bundled = true
const install = vi.fn<() => Promise<string | null>>()
vi.mock('../../../hooks/useEmbedLane', () => ({ useEmbedLane: () => null }))
vi.mock('../../../hooks/useRAG', () => ({
  installsBundledEmbed: async () => bundled,
  useRAG: () => ({ ensureEmbeddingModel: async () => false, installEmbeddingAndDrainQueue: install }),
}))

import { RAGPanel } from '../RAGPanel'
import { useRAGStore } from '../../../stores/ragStore'

beforeEach(() => {
  install.mockReset()
  // As the hook does it: the offer goes, whatever came of it.
  install.mockImplementation(async () => { useRAGStore.getState().setEmbeddingInstallPrompt(false); return 'the disk is full' })
  useRAGStore.setState({ embeddingInstallPrompt: true })
})
afterEach(cleanup)

it('a failed install says why and is offered again', async () => {
  render(<RAGPanel conversationId="c1" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
  expect(await screen.findByText('The model could not be installed: the disk is full')).toBeTruthy()
  expect(screen.getByTestId('documents-install')).toBeTruthy()
})

it('names the size of the file it fetches', async () => {
  render(<RAGPanel conversationId="c1" />)
  expect(await screen.findByText(/nomic-embed-text \(84 MB\)/)).toBeTruthy()
  cleanup()
  bundled = false
  render(<RAGPanel conversationId="c1" />)
  expect(await screen.findByText(/nomic-embed-text \(274 MB\)/)).toBeTruthy()
})
