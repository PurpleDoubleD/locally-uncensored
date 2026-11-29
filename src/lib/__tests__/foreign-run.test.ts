// A run belongs to the tab it started in (29.11.2026): a character training
// stood with its progress and a Cancel that ended it in every tab of Create.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { foreignRun, foreignRunLine } from '../foreign-run'
import { useCreateStore } from '../../stores/createStore'

const src = (p: string) => readFileSync(join(__dirname, '..', '..', p), 'utf8')

describe('a run of another tab', () => {
  beforeEach(() => {
    useCreateStore.getState().setIsGenerating(false)
    useCreateStore.getState().setIntent('image')
  })

  it('keeps the tab it started in, and only while it runs', () => {
    const st = useCreateStore.getState
    st().setIntent('music')
    st().setIsGenerating(true)
    expect(st().runIntent).toBe('music')
    expect(foreignRun(st())).toBeNull()
    st().setIntent('video')
    expect(foreignRun(st())).toBe('music')
    // A chain's next step does not move it.
    st().setIsGenerating(true)
    expect(st().runIntent).toBe('music')
    st().setIsGenerating(false)
    expect(st().runIntent).toBeNull()
    expect(foreignRun(st())).toBeNull()
  })

  it('says where the run is, in one plain line', () => {
    expect(foreignRunLine('character')).toBe('Character is running. Its progress and Cancel are in that tab.')
    expect(foreignRunLine('music')).toMatch(/^Music is running\./)
  })

  it('has no Cancel and no progress outside its tab, and starts nothing there', () => {
    const composer = src('components/create/experimental/Composer.tsx')
    const branch = composer.slice(composer.indexOf(') : otherTabRun ? ('), composer.indexOf(') : hubRun ? ('))
    expect(branch).toContain('disabled>Create</Button>')
    expect(branch).not.toContain('Cancel')
    expect(composer).toContain('(s.isGenerating && foreignRun(s) === null)')
    expect(composer).toContain('if (canGenerate && !isGenerating && !otherTabRun) guardedGenerate()')
    const stage = src('components/create/experimental/Stage.tsx')
    expect(stage).toContain('(s.isGenerating && foreignRun(s) === null)')
    expect(stage).toContain('data-testid="other-tab-run"')
    // The line stands in the middle of the stage, not at its top edge.
    expect(stage).toMatch(/className="[^"]*\bmy-auto\b[^"]*" data-testid="other-tab-run"/)
    expect(src('hooks/useCreate.ts')).toContain('if (foreignRun(useCreateStore.getState())) return')
  })
})
