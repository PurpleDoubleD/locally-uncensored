/**
 * A168 (GH #381): 65536 sent to a model trained on 32768 ran with 32768
 * (Ollama `/api/ps` context_length, Mac-Testbau 21.12.2026), while the counter
 * read "64K" and the history budget planned for 64K. The counter and the
 * budget now say what runs.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../api/ollama', async (orig) => ({
  ...(await orig<typeof import('../../api/ollama')>()),
  getModelContextInfoCached: vi.fn(async () => ({ max: 32768, known: true })),
}))

import { resolveModelContext } from '../useActiveContextWindow'
import { getModelContextInfoCached } from '../../api/ollama'

const knobs = (override: number) => ({ override, builtinCtx: 8192 })

describe('the Ollama window is what the model runs with', () => {
  it('64K picked for a 32K model reads 32K and says it was capped', async () => {
    const r = await resolveModelContext('qwen2.5:0.5b', 'chat', knobs(65536))
    expect(r.contextWindow).toBe(32768)
    expect(r.sendWindow).toBe(32768)
    expect(r.clampedFrom).toBe(65536)
  })

  it('a pick inside the trained length is shown as picked', async () => {
    const r = await resolveModelContext('qwen2.5:0.5b', 'chat', knobs(24576))
    expect(r.contextWindow).toBe(24576)
    expect(r.clampedFrom).toBeUndefined()
  })

  it('a server that named no maximum caps nothing (GH #166)', async () => {
    vi.mocked(getModelContextInfoCached).mockResolvedValueOnce({ max: 4096, known: false })
    const r = await resolveModelContext('kobold', 'chat', knobs(65536))
    expect(r.contextWindow).toBe(65536)
  })
})
