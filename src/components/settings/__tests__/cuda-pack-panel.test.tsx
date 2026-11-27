/**
 * @vitest-environment jsdom
 *
 * 314-CUDA: the CUDA pack panel in Settings, Hardware. Shown only where Rust
 * says the pack exists (Windows/Linux x86_64) and an NVIDIA card is there;
 * says "not available in this build" while the module pin is empty; follows
 * a download with bytes, speed and time left; passes the mode to Rust.
 *
 * Run: npx vitest run src/components/settings/__tests__/cuda-pack-panel.test.tsx
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import type { CudaPackStatus } from '../EngineCudaPack'

const calls: Array<{ cmd: string; args?: unknown }> = []
let status: CudaPackStatus
vi.mock('../../../api/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/backend')>()),
  isTauri: () => true,
  openExternal: vi.fn(async () => {}),
  backendCall: vi.fn(async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args })
    if (cmd === 'engine_cuda_status') return status
    return null
  }),
}))

const { EngineCudaPack, cudaPackVisible, cudaProgressLine } = await import('../EngineCudaPack')

function base(): CudaPackStatus {
  return {
    supported: true,
    available: false,
    installed: false,
    mode: 'auto',
    cudaVersion: '13.5.0',
    cudaPublished: '2026-11-04',
    llamaCommit: '19bc41dbb41e858eebc269b49ccdec1f0d28880c',
    downloadBytes: 429_146_769,
    nvidiaSource: 'https://developer.download.nvidia.com/compute/cuda/redist/redistrib_13.5.0.json',
    moduleSource: null,
    licenseUrl: 'https://docs.nvidia.com/cuda/eula/index.html',
    minDriver: 580,
    cards: [{ index: 0, name: 'NVIDIA GeForce RTX 3060', driver: '591.44', compute: '8.6' }],
    fitNotes: [],
    install: { running: false, cancelling: false, done: 0, total: 0, speed: 0, phase: '', error: null },
    runningOn: null,
    note: null,
  }
}

describe('CUDA pack panel', () => {
  beforeEach(() => {
    calls.length = 0
    status = base()
  })
  afterEach(() => cleanup())

  it('is hidden on a Mac and without an NVIDIA card', () => {
    expect(cudaPackVisible({ ...base(), supported: false }, [{ vendor: 'nvidia' }])).toBe(false)
    expect(cudaPackVisible({ ...base(), cards: [] }, [{ vendor: 'amd' }])).toBe(false)
    expect(cudaPackVisible({ ...base(), cards: [] }, [{ vendor: 'nvidia' }])).toBe(true)
    expect(cudaPackVisible(null, [{ vendor: 'nvidia' }])).toBe(false)
  })

  it('says the pack is not in this build and offers no download', async () => {
    render(<EngineCudaPack gpus={[]} />)
    await screen.findByTestId('engine-cuda-unavailable')
    expect(screen.queryByTestId('engine-cuda-download')).toBeNull()
    expect(screen.getByText(/nvidia\.com/)).toBeTruthy()
    expect(screen.getByText('NVIDIA CUDA EULA')).toBeTruthy()
  })

  it('downloads, then follows the bar with bytes, speed and time left', async () => {
    status = { ...base(), available: true }
    render(<EngineCudaPack gpus={[]} />)
    fireEvent.click(await screen.findByTestId('engine-cuda-download'))
    expect(calls.some((c) => c.cmd === 'engine_cuda_install')).toBe(true)
    const line = cudaProgressLine({ running: true, cancelling: false, done: 100 * 1024 * 1024, total: 400 * 1024 * 1024, speed: 10 * 1024 * 1024, phase: 'Downloading cuBLAS 13.10.0.20', error: null })
    expect(line).toBe('Downloading cuBLAS 13.10.0.20 (100.0 MB of 400.0 MB, 10.0 MB/s, ~30s left)')
  })

  it('shows Remove once installed and passes the mode to Rust', async () => {
    status = { ...base(), available: true, installed: true, runningOn: 'vulkan', note: 'The LU Engine did not start on CUDA (x), so it runs on Vulkan for this session.' }
    render(<EngineCudaPack gpus={[]} />)
    await screen.findByTestId('engine-cuda-installed')
    expect(screen.getByText(/runs on Vulkan for this session/)).toBeTruthy()
    fireEvent.click(screen.getByLabelText(/^CUDA/))
    await waitFor(() => expect(calls.find((c) => c.cmd === 'engine_cuda_set_mode')?.args).toEqual({ mode: 'cuda' }))
    fireEvent.click(screen.getByText('Remove'))
    await waitFor(() => expect(calls.some((c) => c.cmd === 'engine_cuda_remove')).toBe(true))
  })
})
