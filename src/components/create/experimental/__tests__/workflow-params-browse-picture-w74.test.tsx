// @vitest-environment jsdom
/**
 * W74 (Discord feature-requests, 27.11.2026): an image input of an own
 * workflow only offered the files already in ComfyUI's input folder. It has a
 * Browse button now: the picture goes into that folder and the field takes it.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/workflow-params-browse-picture-w74.test.tsx
 */
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import objectInfo from '../../../../api/__tests__/fixtures/comfy-ui/object-info.json'
import type { ComfyApiGraph } from '../../../../types/comfy-graph'
import type { WorkflowTemplate } from '../../../../types/workflows'

const upload = vi.hoisted(() => vi.fn(async (_f: File) => 'my_photo.png'))
vi.mock('../../../../api/comfyui', async (orig) => ({ ...(await orig<typeof import('../../../../api/comfyui')>()), uploadImage: (f: File) => upload(f) }))
const loadNodeDefs = vi.fn(async (_types: string[]): Promise<unknown> => objectInfo)
vi.mock('../../../../api/workflow-import', () => ({ loadNodeDefs: (t: string[]) => loadNodeDefs(t) }))

const { useWorkflowStore } = await import('../../../../stores/workflowStore')
const { autoDetectParameterMap } = await import('../../../../api/workflows')
const { WorkflowParams, __clearWorkflowParamDefsForTests } = await import('../WorkflowParams')

const graph: ComfyApiGraph = {
  '1': { class_type: 'LoadImage', inputs: { image: 'example.png' }, _meta: { title: 'Start picture' } },
  '2': { class_type: 'LoadImage', inputs: { image: 'portrait.jpg' }, _meta: { title: 'Face' } },
  '3': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1 } },
}
const template: WorkflowTemplate = {
  id: 'wf-pics', name: 'Two pictures', description: '', source: 'manual', modelTypes: ['wan'], mode: 'video',
  workflow: graph, parameterMap: autoDetectParameterMap(graph), installedAt: 1,
}

beforeEach(() => {
  __clearWorkflowParamDefsForTests()
  upload.mockClear()
  useWorkflowStore.setState({ installedWorkflows: [template], paramOverrides: {}, modelNameAssignments: {}, modelTypeAssignments: {}, modelTags: {}, workflowTags: {} })
})
afterEach(() => cleanup())

describe('W74: Browse for an image input', () => {
  it('a picked file goes to ComfyUI and the field takes its name', async () => {
    render(createElement(WorkflowParams, { workflow: template }))
    await waitFor(() => expect(loadNodeDefs).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Face/ }))
    const row = await screen.findByTestId('wf-param-2-image')
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'photo.png', { type: 'image/png' })
    fireEvent.change(within(row).getByLabelText('Pick a picture for this input'), { target: { files: [file] } })
    await waitFor(() => expect(useWorkflowStore.getState().paramOverrides['wf-pics']?.['2']?.image).toBe('my_photo.png'))
    expect(upload).toHaveBeenCalledWith(file)
    expect(within(row).getByRole('button', { name: 'Image' }).textContent).toContain('my_photo.png')
  })

  it('COUNTER-CHECK: a file that is no picture is refused with a line, nothing is uploaded', async () => {
    render(createElement(WorkflowParams, { workflow: template }))
    await waitFor(() => expect(loadNodeDefs).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: /Face/ }))
    const row = await screen.findByTestId('wf-param-2-image')
    fireEvent.change(within(row).getByLabelText('Pick a picture for this input'), { target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] } })
    expect((await within(row).findByRole('alert')).textContent).toMatch(/not supported/)
    expect(upload).not.toHaveBeenCalled()
  })
})
