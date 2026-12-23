// @vitest-environment jsdom
/**
 * GH #255 in Memory settings: the embedding model can be chosen where Ollama
 * embeds, and ticked memories move into one project with one click.
 *
 * Run: npx vitest run src/components/settings/__tests__/memory-settings-move-and-model-255.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const env = vi.hoisted(() => ({ lane: 'ollama-local' as string }))
vi.mock('../../../hooks/useEmbedLane', () => ({
  useEmbedLane: () => ({ lane: env.lane, endpoint: null }),
}))
vi.mock('../../../api/ollama', async (orig) => ({
  ...(await orig<typeof import('../../../api/ollama')>()),
  listModels: async () => [{ name: 'nomic-embed-text:latest' }, { name: 'bge-m3:latest' }, { name: 'gemma4:31b' }],
}))

import { MemoryEmbedModel } from '../MemoryEmbedModel'
import { MemoryMoveBar } from '../MemoryMoveBar'
import { useMemoryStore, __setMemoryEmbedFn } from '../../../stores/memoryStore'
import type { MemoryFile } from '../../../types/agent-mode'

function mem(id: string, extra: Partial<MemoryFile> = {}): MemoryFile {
  return { id, type: 'user', title: id, description: '', content: `Fact ${id}`, tags: [], source: 'manual', createdAt: 1, updatedAt: 1, ...extra }
}

beforeEach(() => {
  env.lane = 'ollama-local'
  __setMemoryEmbedFn(async (texts) => texts.map(() => [1]))
  useMemoryStore.setState({ entries: [], settings: { autoExtractEnabled: false, autoExtractInAllModes: false, maxMemoriesInPrompt: 10, maxMemoryChars: 3000 } })
})
afterEach(() => { cleanup(); __setMemoryEmbedFn() })

describe('embedding model for memories', () => {
  it('offers the embedders of Ollama, nomic-embed-text first, and stores the choice', async () => {
    render(<MemoryEmbedModel />)
    const select = screen.getByTestId('memory-embed-model') as HTMLSelectElement
    await waitFor(() => expect([...select.options].map((o) => o.value)).toEqual(['', 'bge-m3:latest']))
    expect(select.options[0].textContent).toBe('nomic-embed-text')
    fireEvent.change(select, { target: { value: 'bge-m3:latest' } })
    expect(useMemoryStore.getState().settings.embeddingModel).toBe('bge-m3:latest')
  })

  it('is not shown where the LU Engine embeds, there is nothing to choose', () => {
    env.lane = 'bundled'
    render(<MemoryEmbedModel />)
    expect(screen.queryByTestId('memory-embed-model-row')).toBeNull()
  })
})

describe('moving ticked memories', () => {
  it('moves them into the project of the open chat and says how many', () => {
    useMemoryStore.setState({ entries: [mem('a'), mem('b'), mem('c')] })
    const done = vi.fn()
    const { rerender } = render(<MemoryMoveBar selected={['a', 'b']} shown={['a', 'b', 'c']} project="story" onSelect={() => {}} onDone={done} />)
    expect((screen.getByTestId('memory-move-project') as HTMLInputElement).value).toBe('story')
    fireEvent.click(screen.getByTestId('memory-move'))
    expect(done).toHaveBeenCalled()
    expect(useMemoryStore.getState().entries.map((e) => e.scope)).toEqual(['story', 'story', undefined])
    rerender(<MemoryMoveBar selected={[]} shown={['a', 'b', 'c']} project="story" onSelect={() => {}} onDone={done} />)
    expect(screen.getByRole('status').textContent).toBe('2 memories moved to project story.')
  })

  it('selects all shown with one click', () => {
    const onSelect = vi.fn()
    render(<MemoryMoveBar selected={['a']} shown={['a', 'b', 'c']} onSelect={onSelect} onDone={() => {}} />)
    fireEvent.click(screen.getByText('Select all shown'))
    expect(onSelect).toHaveBeenCalledWith(['a', 'b', 'c'])
  })

  it('stays out of the way while nothing is ticked', () => {
    render(<MemoryMoveBar selected={[]} shown={['a']} onSelect={() => {}} onDone={() => {}} />)
    expect(screen.queryByTestId('memory-move-bar')).toBeNull()
  })
})
