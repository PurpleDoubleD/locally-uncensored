// @vitest-environment jsdom
/**
 * GH #313: Output shape in Edit offers "Same as input" and "Scale up to fit"
 * on ComfyUI, and its line names the size the run makes. "Custom size" at
 * 1360x768 said 1376x768 until 3.1.9 (Qwen-Image 2.1).
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/output-shape-313.test.tsx
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => false }))
vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({
    samplerList: [], schedulerList: [], loraList: [], vaeList: [], refreshModelLists: vi.fn(),
  }),
}))

import { ParamGroups } from '../ParamGroups'
import { useCreateStore } from '../../../../stores/createStore'
import { classifyModel } from '../../../../api/comfyui'

const MODEL = 'qwen_image_2.1_int8_convrot.safetensors'

function setup(width: number, height: number) {
  useCreateStore.setState({
    backend: 'local', isGenerating: false, transparentBackground: false, improvePrompt: false,
    cloudStudioOptions: {}, cloudOp: null, utilityOp: null, removebg: false, textEncoderList: [],
    imageModelList: [{ name: MODEL, type: classifyModel(MODEL) }], qwenEditShape: 'source',
  } as never)
  useCreateStore.getState().setImageModel(MODEL, classifyModel(MODEL))
  useCreateStore.getState().setIntent('edit')
  useCreateStore.setState({ width, height, source: { filename: 'p.png', url: 'blob:p', width: 800, height: 1200 } } as never)
}

const line = () => screen.getByTestId('qwen-edit-shape-line').textContent
const pick = (name: string) => fireEvent.click(screen.getByRole('radio', { name }))

afterEach(() => { cleanup() })

describe('Output shape in Edit', () => {
  it('offers the four shapes', () => {
    setup(1600, 1600)
    render(<ParamGroups />)
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['Like the picture', 'Custom size', 'Same as input', 'Scale up to fit'])
  })

  it('THE REPORT: "Custom size" at 1360x768 names 1360x768', () => {
    setup(1360, 768)
    render(<ParamGroups />)
    pick('Custom size')
    expect(line()).toContain('1360×768 px')
  })

  it('"Scale up to fit" names the grown size, "Same as input" the picture\'s', () => {
    setup(1600, 1600)
    render(<ParamGroups />)
    pick('Scale up to fit')
    expect(useCreateStore.getState().qwenEditShape).toBe('fit')
    expect(line()).toContain('1072×1600 px')
    pick('Same as input')
    expect(line()).toContain('800×1200 px')
  })
})
