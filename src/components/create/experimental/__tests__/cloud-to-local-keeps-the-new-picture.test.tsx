// @vitest-environment jsdom
/**
 * A picture picked on the cloud is staged for ComfyUI when the user switches
 * to local. The upload takes a moment; whoever picks another picture in that
 * moment kept getting the old one back (lib/create/late-input).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'

const io = vi.hoisted(() => ({ staging: new Map<string, () => void>() }))
vi.mock('../loadImage', async (orig) => ({
  ...(await orig<object>()),
  ensureLocalFilename: vi.fn((ref: { url: string; filename: string }) => (ref.filename ? Promise.resolve(ref)
    : new Promise((resolve) => { io.staging.set(ref.url, () => resolve({ ...ref, filename: `staged-${ref.url}` })) }))),
}))
vi.mock('../../../../hooks/useCreate', () => ({
  useCreate: () => ({
    generate: vi.fn(), cancel: vi.fn(), samplerList: [], schedulerList: [], connected: true,
    modelsLoaded: true, modelLoadError: null, mlxMissing: false,
    checkConnection: vi.fn(async () => true), fetchModels: vi.fn(async () => undefined),
  }),
}))
vi.mock('../../../../hooks/useCloudCreate', () => ({ useCloudCreate: () => ({}), hasActiveCloudRun: () => false }))
vi.mock('../../../../hooks/useCloudSession', () => ({ useCloudSession: () => ({ cloudAvailable: false, quota: null, refreshQuota: vi.fn() }) }))
vi.mock('../../../../api/comfyui', async (orig) => ({
  ...(await orig<object>()),
  listedLoras: vi.fn(async () => []), getVAEModels: vi.fn(async () => []),
  checkComfyConnection: vi.fn(async () => true), refreshComfyModels: vi.fn(async () => true),
}))
vi.mock('../../../../api/comfyui-nodes', () => ({ getAllNodeInfo: vi.fn(async () => ({})), clearNodeCache: vi.fn() }))
vi.mock('../../../../api/backend', async (orig) => ({
  ...(await orig<object>()), backendCall: vi.fn(async () => ({})), isMacOS: () => false, isLinux: () => false,
}))

import { CreateExpProvider } from '../CreateContext'
import { useCreateStore, type ImageRef } from '../../../../stores/createStore'

const pic = (name: string): ImageRef => ({ filename: '', url: `data:${name}`, width: 8, height: 8 })
const store = () => useCreateStore.getState()
const staged = (name: string) => act(async () => { io.staging.get(`data:${name}`)!(); for (let i = 0; i < 8; i++) await Promise.resolve() })

beforeEach(() => {
  io.staging.clear()
  store().setIntent('edit')
  useCreateStore.setState({ backend: 'local', source: pic('a'), mask: pic('mask'), references: [pic('r1'), pic('r2')] } as never)
})
afterEach(() => cleanup())

describe('cloud to local', () => {
  it('nothing picked meanwhile: everything gets its file', async () => {
    render(<CreateExpProvider><i /></CreateExpProvider>)
    for (const n of ['a', 'mask', 'r1', 'r2']) await staged(n)
    expect(store().source?.filename).toBe('staged-data:a')
    expect(store().mask?.filename).toBe('staged-data:mask')
    expect(store().references.map((r) => r.filename)).toEqual(['staged-data:r1', 'staged-data:r2'])
  })

  it('another picture, no mask and one reference less picked meanwhile: they stay', async () => {
    render(<CreateExpProvider><i /></CreateExpProvider>)
    act(() => { store().setSource(pic('b')); store().setMask(null); store().removeReference(0) })
    for (const n of ['a', 'mask', 'r1', 'r2']) await staged(n)
    expect(store().source?.url).toBe('data:b')
    expect(store().mask).toBeNull()
    expect(store().references.map((r) => r.filename)).toEqual(['staged-data:r2'])
  })
})
