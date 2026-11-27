// @vitest-environment jsdom
/**
 * C55: the cast panel on the Image tab. One character: one quiet link, the
 * note as before. Two or three: a row each with place and prompt, and a cast
 * that cannot run here says why.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/two-characters-cast-panel.test.tsx
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../../../../api/mlx-image', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../../../../api/mlx-image')),
  isMlxImageHost: () => false,
}))
vi.mock('../../../../api/comfyui', async () => {
  const actual = await vi.importActual<typeof import('../../../../api/comfyui')>('../../../../api/comfyui')
  return { ...actual, getLoraModels: vi.fn(async () => ['char_mira_zimage.safetensors', 'char_otto_zimage.safetensors', 'char_ines_zimage.safetensors', 'grain.safetensors']) }
})

import { CastPanel, castShown } from '../CastPanel'
import { CharacterNote } from '../CharacterChip'
import { useCreateStore, type CreateIntent } from '../../../../stores/createStore'
import { classifyModel, type ClassifiedModel } from '../../../../api/comfyui'

const model = (name: string): ClassifiedModel => ({ name, type: classifyModel(name), source: 'diffusion_model' })
const QWEN = model('qwen_image_2512_fp8_e4m3fn.safetensors')
const ZIMG = model('z_image_bf16.safetensors')
const MIRA = { id: 'local:char_mira_zimage.safetensors', name: 'mira', triggerWord: 'mira', family: 'zimage' }

function on(intent: CreateIntent, imageModel = ZIMG) {
  useCreateStore.setState({
    backend: 'local', cloudOp: null, utilityOp: null, removebg: false, source: null, mask: null,
    imageModelList: [QWEN, ZIMG], imageModel: imageModel.name, imageModelType: imageModel.type,
    selectedLoras: [], selectedCharacter: null, castExtras: [], castLead: { area: 'left', prompt: '' },
  } as never)
  useCreateStore.getState().setIntent(intent)
  useCreateStore.getState().setSelectedCharacter(MIRA)
  render(<><CharacterNote /><CastPanel /></>)
}

beforeEach(() => cleanup())

describe('the cast panel', () => {
  it('stands on the Image tab of this machine, ComfyUI or the Mac', () => {
    expect(castShown('local', 'image', MIRA)).toBe(true)
    expect(castShown('local', 'edit', MIRA)).toBe(false)
    expect(castShown('local', 'video', MIRA)).toBe(false)
    expect(castShown('cloud', 'image', MIRA)).toBe(false)
    expect(castShown('local', 'image', { ...MIRA, id: 'mlx:char_mira_zimage.safetensors' })).toBe(true)
    expect(castShown('local', 'image', { ...MIRA, id: 'cloud:mira' })).toBe(false)
  })

  it('with one character: the note as before and one link', async () => {
    on('image')
    expect(screen.getByTestId('character-note').textContent).toMatch(/goes into your prompt/)
    expect(await screen.findByTestId('cast-add')).toBeTruthy()
    expect(screen.queryByTestId('cast-panel')).toBeNull()
  })

  it('a second character gets its own row, place and prompt; the old note goes', async () => {
    on('image')
    fireEvent.click(await screen.findByTestId('cast-add'))
    expect(await screen.findByTestId('cast-panel')).toBeTruthy()
    expect(screen.queryByTestId('character-note')).toBeNull()
    const s = useCreateStore.getState()
    expect(s.castExtras).toHaveLength(1)
    expect(s.castExtras[0].area).toBe('right')
    fireEvent.change(screen.getByLabelText(`Prompt for ${s.castExtras[0].character.name}`), { target: { value: 'grey beard' } })
    expect(useCreateStore.getState().castExtras[0].prompt).toBe('grey beard')
    fireEvent.change(screen.getByLabelText('Prompt for mira'), { target: { value: 'red coat' } })
    expect(useCreateStore.getState().castLead.prompt).toBe('red coat')
    expect(screen.getByText(/Add character \(2\/3\)/)).toBeTruthy()
  })

  it('two characters on one place: says so', async () => {
    on('image')
    fireEvent.click(await screen.findByTestId('cast-add'))
    useCreateStore.getState().updateCastExtra(0, { area: 'left' })
    expect((await screen.findByTestId('cast-problem')).textContent).toMatch(/own place/)
  })

  it('a model other than Z Image: says so and offers the switch', async () => {
    on('image', QWEN)
    fireEvent.click(await screen.findByTestId('cast-add'))
    const problem = await screen.findByTestId('cast-problem')
    expect(problem.textContent).toMatch(/Z Image/)
    fireEvent.click(screen.getByText('Switch model'))
    expect(useCreateStore.getState().imageModel).toBe(ZIMG.name)
  })

  it('removing the chip character leaves the next one on the chip', async () => {
    on('image')
    fireEvent.click(await screen.findByTestId('cast-add'))
    const next = useCreateStore.getState().castExtras[0].character
    fireEvent.click(screen.getByLabelText('Remove mira from the picture'))
    const s = useCreateStore.getState()
    expect(s.selectedCharacter?.id).toBe(next.id)
    expect(s.castExtras).toEqual([])
  })
})
