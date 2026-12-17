// @vitest-environment jsdom
/**
 * The phone's model search with a pasted Hugging Face repo that has no GGUF
 * file showed "No model found" over an empty list. The desktop names the
 * reason since A120 (bc484eefd, api/discover.ts); the phone now says the
 * same sentence. Other failures keep the empty list.
 *
 * Run: npx vitest run src/mobile/screens/models/__tests__/repo-without-gguf.dom.test.tsx
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderHook, waitFor } from '@testing-library/react'

const answer = vi.hoisted(() => ({ fn: null as null | (() => Promise<unknown>) }))
vi.mock('../../../../api/discover', async (orig) => ({
  ...(await orig<typeof import('../../../../api/discover')>()),
  searchHuggingFaceModels: () => answer.fn!(),
}))
vi.mock('../parts/hits', () => ({ loadVariantsOf: () => {} }))

import { HfSearchError } from '../../../../api/discover'
import { useSearch } from '../parts/search'

const REPO = 'https://huggingface.co/someone/Qwen4-35B-A3B-Uncensored'

describe('a repo without a GGUF file', () => {
  it('the search hands the page the reason', async () => {
    answer.fn = async () => { throw new HfSearchError('no-gguf', 'someone/Qwen4-35B-A3B-Uncensored') }
    const { result } = renderHook(() => useSearch(REPO, true))
    await waitFor(() => expect(result.current.state).toBe('ready'))
    expect(result.current).toMatchObject({
      hits: [],
      note: 'someone/Qwen4-35B-A3B-Uncensored has no GGUF file, so LU cannot run it. Search for its name instead, a GGUF copy often exists.',
    })
  })

  it('Gegenprobe: an unreachable Hugging Face stays an empty list without a note', async () => {
    answer.fn = async () => { throw new HfSearchError('offline', 'down') }
    const { result } = renderHook(() => useSearch('qwen', true))
    await waitFor(() => expect(result.current.state).toBe('ready'))
    expect(result.current).toEqual({ state: 'ready', hits: [], note: undefined })
  })

  it('the empty state shows the note in place of the plain sentence', () => {
    const page = readFileSync(join(__dirname, '..', 'ModelsPage.tsx'), 'utf8')
    expect(page).toContain("{search.state === 'ready' && search.note ? search.note : S.models.searchEmpty(asked)}")
  })
})
