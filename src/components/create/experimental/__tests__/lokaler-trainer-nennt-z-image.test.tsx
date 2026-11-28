// @vitest-environment jsdom
/**
 * GH #210 (31.10.2026, Linux Mint, RX 9070 XT, 3.0.8): with Qwen-Image 2.1
 * picked, Train new made a Z-Image LoRA, and the tester read that as the wrong
 * model trained. The local trainer trains on Z-Image Base alone (musubi, the
 * three TRAINER_BASE_FILES); the picked image model never reaches it. Nothing
 * said so before the run. Now a line under the trainer does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../../../../api/backend', () => ({
  isTauri: () => true,
  isMacOS: () => false,
  isWindows: () => false,
  isLinux: () => true,
  backendCall: vi.fn(async () => ({ status: 'ok' })),
}))
vi.mock('../../../../api/trainer', async () => {
  const actual = await vi.importActual<typeof import('../../../../api/trainer')>('../../../../api/trainer')
  return {
    ...actual,
    characterTrainerStatus: vi.fn(async () => ({
      envReady: true, basesReady: true, root: '/data/lu/musubi', customized: false, suggestedRoot: null,
      install: { status: 'done', step: '', percent: 100 },
    })),
    installCharacterTrainer: vi.fn(async () => undefined),
  }
})
vi.mock('../../../../api/comfyui', () => ({ getLoraModels: vi.fn(async () => []), getSystemVRAM: vi.fn(async () => null) }))
vi.mock('../../../../hooks/useGraphicsMemory', () => ({ useGraphicsCardGb: () => 16 }))
vi.mock('../../../../api/cloud/loras', () => ({ listLoras: vi.fn(async () => []), deleteLora: vi.fn() }))

import { SpecialControls } from '../SpecialIntentControls'
import { useCreateStore } from '../../../../stores/createStore'

beforeEach(() => {
  cleanup()
  useCreateStore.setState({ backend: 'local', characterTab: 'train', trainKind: 'character', trainBase: 'zimage', imageModel: 'qwen_image_2.1_fp8.safetensors' } as never)
})

describe('the local trainer says which model it trains', () => {
  it('with Qwen-Image 2.1 picked, the line says the character comes out for Z-Image', async () => {
    render(<SpecialControls intent="character" />)
    const line = await screen.findByTestId('local-train-family-note')
    expect(line.textContent).toBe('The local trainer makes a Z-Image character. Use it with a Z-Image model.')
  })

  it('in style mode it says style', async () => {
    render(<SpecialControls intent="character" />)
    await screen.findByTestId('local-train-family-note')
    fireEvent.click(screen.getByRole('radio', { name: 'Style / concept' }))
    expect(screen.getByTestId('local-train-family-note').textContent).toContain('makes a Z-Image style')
  })

  // 3.1.4: the call carries the base picked at the top (TrainBaseChip), never
  // the image model; missing is Z-Image on the Rust side.
  it('the training call carries the base, not the picked image model', () => {
    const api = readFileSync(resolve(__dirname, '../../../../api/trainer.ts'), 'utf8')
    expect(api).toContain("backendCall('start_character_training', { setId, name, triggerWord, steps: steps ?? null, preset: preset ?? null, kind: kind ?? null, base: base ?? null })")
  })

  it('with FLUX.2 Klein picked as the base, the line names it', async () => {
    useCreateStore.setState({ trainBase: 'flux2klein' } as never)
    render(<SpecialControls intent="character" />)
    const line = await screen.findByTestId('local-train-family-note')
    expect(line.textContent).toBe('The local trainer makes a FLUX.2 Klein 4B character. Use it with a FLUX.2 Klein 4B model.')
  })

  it('Krea 2 shows its license where the base is picked', async () => {
    useCreateStore.setState({ trainBase: 'krea2' } as never)
    render(<SpecialControls intent="character" />)
    const line = await screen.findByTestId('local-train-family-note')
    expect(line.textContent).toContain('Krea 2 Community License: free up to $1M yearly revenue.')
  })

  it('a base the trainer refuses says why instead of a download', async () => {
    useCreateStore.setState({ trainBase: 'qwenimage21' } as never)
    render(<SpecialControls intent="character" />)
    expect((await screen.findByTestId('train-base-refusal')).textContent).toContain('development branch')
    expect(screen.queryByText('Download base files')).toBeNull()
  })
})
