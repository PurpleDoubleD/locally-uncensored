// @vitest-environment jsdom
/**
 * GH #436: the setup card of Remove Background installed the ComfyUI-RMBG pack,
 * whose requirements take protobuf back a major version. A ComfyUI with its
 * own cutout nodes needs one model file and no pack.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/cutout-setup-without-the-pack-436.test.tsx
 */
import { useEffect } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, act } from '@testing-library/react'

const m = vi.hoisted(() => ({
  getAllNodeInfo: vi.fn(),
  installCustomNodes: vi.fn(),
  nodePacksNotLoaded: vi.fn(),
  restart: vi.fn(),
  download: vi.fn(),
}))

vi.mock('../../../../hooks/useCreate', () => ({
  useCreate: () => ({
    generate: vi.fn(), cancel: vi.fn(), samplerList: [], schedulerList: [], connected: false,
    modelsLoaded: true, modelLoadError: null, mlxMissing: false,
    checkConnection: vi.fn(async () => true), fetchModels: vi.fn(async () => undefined),
  }),
}))
vi.mock('../../../../hooks/useRereadOnReturn', () => ({ useRereadOnReturn: () => undefined }))
vi.mock('../../../../hooks/useCloudCreate', () => ({
  useCloudCreate: () => ({}), hasActiveCloudRun: () => false,
}))
vi.mock('../../../../hooks/useCloudSession', () => ({
  useCloudSession: () => ({ cloudAvailable: false, quota: null, refreshQuota: vi.fn() }),
}))
vi.mock('../../../../api/comfyui', () => ({
  listedLoras: vi.fn(async () => []), getVAEModels: vi.fn(async () => []),
  checkComfyConnection: vi.fn(async () => true), refreshComfyModels: vi.fn(async () => true),
}))
vi.mock('../../../../api/comfyui-nodes', () => ({
  getAllNodeInfo: m.getAllNodeInfo, clearNodeCache: vi.fn(),
}))
vi.mock('../../../../api/discover', () => ({
  installCustomNodes: m.installCustomNodes, nodePacksNotLoaded: m.nodePacksNotLoaded,
  assertBundleFits: vi.fn(async () => undefined),
  checkBundlesOnDisk: vi.fn(async () => ({ files: [] })),
  startModelDownload: vi.fn(), getDownloadProgress: vi.fn(),
  modelsNotVisibleInComfy: vi.fn(async () => []), judgeableFolders: vi.fn(async () => new Set()),
}))
vi.mock('../../../../lib/starter-bundle', () => ({
  starterBundleFor: () => ({ name: 'Swap', files: [], customNodes: ['controlnet-aux'] }),
}))
vi.mock('../../../../api/comfy-restart', () => ({ restartComfyForNewNodes: m.restart }))
vi.mock('../../../../api/backend', async (original) => ({
  ...(await original<typeof import('../../../../api/backend')>()),
  backendCall: vi.fn(async () => ({ running: true })), isMacOS: () => false, isLinux: () => false,
}))
vi.mock('../../../../lib/bundle-install', async (original) => ({
  ...(await original<typeof import('../../../../lib/bundle-install')>()),
  waitOrAbort: vi.fn(async () => undefined),
  downloadBundleFiles: m.download,
}))

import { CreateExpProvider, useCreateExp } from '../CreateContext'
import { useCreateStore } from '../../../../stores/createStore'

type Api = ReturnType<typeof useCreateExp>
function Grab({ onApi }: { onApi: (api: Api) => void }) {
  const api = useCreateExp()
  useEffect(() => { onApi(api) })
  return null
}


const node = { input: { required: {} } }
const core = (files: string[]) => ({
  RemoveBackground: node, InvertMask: node, JoinImageWithAlpha: node,
  LoadBackgroundRemovalModel: { input: { required: { bg_removal_name: ['COMBO', { options: files }] } } },
})

async function setUp() {
  let api: Api | undefined
  render(<CreateExpProvider><Grab onApi={(a) => { api = a }} /></CreateExpProvider>)
  await act(async () => {
    const run = api!.installCapability('rmbg')
    await vi.advanceTimersByTimeAsync(30_000)
    await run
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  m.installCustomNodes.mockResolvedValue(undefined)
  m.restart.mockResolvedValue(undefined)
  m.download.mockResolvedValue(undefined)
  useCreateStore.setState({ caps: { rmbg: false, 'inpaint-nodes': true, dwpose: false, depth: false } } as never)
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const ready = () => useCreateStore.getState().caps.rmbg

describe('the setup of Remove Background', () => {
  it('downloads BiRefNet where ComfyUI has the nodes, and installs no pack', async () => {
    m.getAllNodeInfo.mockResolvedValue(core([]))
    m.download.mockImplementation(async () => { m.getAllNodeInfo.mockResolvedValue(core(['birefnet.safetensors'])) })
    await setUp()
    const [files] = m.download.mock.calls[0] as [{ filename: string; subfolder: string; sha256: string }[]]
    expect(files.map((f) => `${f.subfolder}/${f.filename}`)).toEqual(['background_removal/birefnet.safetensors'])
    expect(files[0].sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(m.installCustomNodes).not.toHaveBeenCalled()
    expect(m.restart).not.toHaveBeenCalled()
    expect(ready()).toBe(true)
  })

  it('fetches nothing when the model of local 3D is there', async () => {
    m.getAllNodeInfo.mockResolvedValue(core(['birefnet.safetensors']))
    await setUp()
    expect(m.download).not.toHaveBeenCalled()
    expect(m.installCustomNodes).not.toHaveBeenCalled()
    expect(ready()).toBe(true)
  })

  it('COUNTER-CHECK: an older ComfyUI still gets the pack', async () => {
    m.getAllNodeInfo.mockResolvedValue({ KSampler: node })
    m.installCustomNodes.mockImplementation(async () => { m.getAllNodeInfo.mockResolvedValue({ RMBG: node }) })
    await setUp()
    expect(m.installCustomNodes).toHaveBeenCalledWith(['rmbg'])
    expect(m.restart).toHaveBeenCalledTimes(1)
    expect(m.download).not.toHaveBeenCalled()
    expect(ready()).toBe(true)
  })
})
