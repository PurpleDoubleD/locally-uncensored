/**
 * W66 (Discord feature-requests, 23.11.2026): "Look now" took the whole
 * ComfyUI output folder into the gallery, the outputs of the user's own
 * workflows included. Folders listed in Settings are left out: the scan steps
 * around them (gallery_files.rs, folder_left_out), entries an earlier look
 * brought back from them leave the gallery, and no file is touched.
 *
 * Run: npx vitest run src/lib/__tests__/gallery-restore-leaves-folders-out-w66.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { inSkippedFolder, normalizeSkipFolder, restoreFromOutputFolder, restoredId, type ScannedFile } from '../gallery-restore'
import { useCreateStore, type GalleryItem } from '../../stores/createStore'
import { restoreLine } from '../../components/create/experimental/GalleryRestore'

const file = (subfolder: string, filename: string): ScannedFile => ({ filename, subfolder, kind: 'image', modifiedMs: 1_700_000_000_000, bytes: 10 })
const restored = (subfolder: string, filename: string): GalleryItem => ({
  id: restoredId(subfolder, filename), type: 'image', filename, subfolder, comfyType: 'output', prompt: '', negativePrompt: '',
  model: '', modelType: 'unknown', seed: 0, steps: 0, cfgScale: 0, sampler: '', scheduler: '', width: 0, height: 0, batchSize: 1, createdAt: 1,
})
// A run of LU's own that happens to sit in the folder.
const ownRun: GalleryItem = { ...restored('my_workflows', 'lu_00001_.png'), id: 'lu-run-1' }

const SCAN: ScannedFile[] = [file('', 'a.png'), file('my_workflows', 'w.png'), file('my_workflows/old', 'o.png'), file('video', 'v.png')]

beforeEach(() => {
  useCreateStore.setState({ gallery: [restored('my_workflows', 'earlier.png'), restored('video', 'kept.png'), ownRun] })
})

describe('W66: folders left out of the gallery restore', () => {
  it('the list keeps a folder with "/" and no slash at the ends', () => {
    expect(normalizeSkipFolder(' \\my_workflows\\old\\ ')).toBe('my_workflows/old')
    expect(normalizeSkipFolder('  ')).toBe('')
  })

  it('a left-out folder takes its subfolders, and only them', () => {
    expect(inSkippedFolder('My_Workflows', ['my_workflows'])).toBe(true)
    expect(inSkippedFolder('my_workflows/old', ['my_workflows'])).toBe(true)
    expect(inSkippedFolder('my_workflows_2', ['my_workflows'])).toBe(false)
    expect(inSkippedFolder('', ['my_workflows'])).toBe(false)
  })

  it('the scan is told the folders, nothing from them comes back, earlier entries from them leave the gallery', async () => {
    const scan = vi.fn(async () => ({ reachable: true, folder: '/c/output', files: SCAN, truncated: false }))
    const r = await restoreFromOutputFolder(scan, ['my_workflows/'])
    expect(scan).toHaveBeenCalledWith(['my_workflows'])
    expect(r.found).toBe(2)
    expect(r.leftOut).toBe(1)
    const names = useCreateStore.getState().gallery.map((g) => `${g.subfolder}/${g.filename}`).sort()
    expect(names).toEqual(['/a.png', 'my_workflows/lu_00001_.png', 'video/kept.png', 'video/v.png'])
    expect(restoreLine(r)).toBe('Found 2 files, 2 are back in the gallery. 1 from the left-out folders is out of the gallery.')
  })

  it('COUNTER-CHECK: with nothing left out the restore is what it was', async () => {
    const r = await restoreFromOutputFolder(async () => ({ reachable: true, folder: '/c/output', files: SCAN, truncated: false }), [])
    expect(r.found).toBe(4)
    expect(r.leftOut).toBe(0)
    expect(useCreateStore.getState().gallery).toHaveLength(7)
  })
})
