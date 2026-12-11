// @vitest-environment jsdom
/**
 * A136 (6): the context list of the LU Engine reaches the model's own ceiling
 * (1M for Qwen 4 35B A3B, read from the file) and warns, without blocking,
 * when the engine says the chosen window does not fit the card or the memory.
 * The sentence is the engine's own (`memoryNote`, vram_plan.rs), the same one
 * Settings shows.
 *
 * Run: npx vitest run src/components/chat/__tests__/die-kontextliste-warnt-beim-motor-a136.test.tsx
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ActiveContext } from '../../../hooks/useActiveContextWindow'

const NOTE = 'With 1M context, 12 of 41 layers fit on the graphics card; the rest run on the processor, which is slower.'
let status: { running: boolean; ctx: number | null; memoryNote?: string | null } = { running: true, ctx: 1048576, memoryNote: NOTE }

vi.mock('../../../hooks/useActiveContextWindow', () => ({
  useActiveContextWindow: (): ActiveContext => ({
    provider: 'builtin', contextWindow: 1048576, modelMax: 1048576, sendWindow: 1048576,
    isTrue: true, adjustable: true, source: 'probe', windowKey: '',
  }),
  useActiveWindowUse: () => 'chat',
}))
vi.mock('../../../api/engine', async () => {
  const actual = await vi.importActual<typeof import('../../../api/engine')>('../../../api/engine')
  return { ...actual, bundledEngineStatus: vi.fn(async () => status) }
})

import { ContextDropdown } from '../ContextDropdown'
import { useModelStore } from '../../../stores/modelStore'

beforeEach(() => {
  cleanup()
  status = { running: true, ctx: 1048576, memoryNote: NOTE }
  useModelStore.setState({ activeModel: 'openai::qwen4-35b' })
})

describe('the context list of the LU Engine', () => {
  it('reaches 1M and says what the engine said about the memory, under the list', async () => {
    render(<ContextDropdown />)
    fireEvent.click(screen.getByRole('button', { name: /^Context window/ }))
    expect(screen.getByRole('button', { name: /1M · max/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^128K/ })).toBeTruthy()
    expect((await screen.findByTestId('context-cpu-note')).textContent).toContain(NOTE)
  })

  it('says nothing when the engine has nothing to say', async () => {
    status = { running: true, ctx: 32768, memoryNote: null }
    render(<ContextDropdown />)
    fireEvent.click(screen.getByRole('button', { name: /^Context window/ }))
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByTestId('context-cpu-note')).toBeNull()
  })
})
