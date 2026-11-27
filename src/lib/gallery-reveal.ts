// "Open file location" in the large view of the gallery (3.1.4, Discord
// 23.11.2026). The file of a local render selected in Explorer or Finder:
// a ComfyUI render in its output folder (commands/gallery_files.rs
// reveal_comfy_output), a render of the Mac's engines in LU's output folders
// (commands/mlx_outputs.rs mlx_output_reveal). A cloud result has no file on
// this computer, so it has no such button.

import { backendCall, isTauri } from '../api/backend'
import { invokeMedia } from '../api/mlx-invoke'

/** The fields of a gallery item read here (declared locally, as in
 *  gallery-trash.ts: the store loads this module). */
interface GalleryFile {
  filename?: string
  subfolder?: string
  comfyType?: string
  jobId?: string
  remoteUrl?: string
  localPath?: string
}

export type RevealWay = 'comfy' | 'mac' | null

/** Where the file of an entry is, or null when it has none on this computer. */
export function revealWay(item: GalleryFile): RevealWay {
  if (item.jobId || item.remoteUrl) return null
  if (item.localPath) return 'mac'
  if (item.filename && (item.comfyType ?? 'output') === 'output') return 'comfy'
  return null
}

/** Shows the file. Returns a line for the user when that did not work. */
export async function revealGalleryFile(item: GalleryFile): Promise<string | null> {
  const way = revealWay(item)
  if (!way || !isTauri()) return 'This entry has no file on this computer.'
  try {
    if (way === 'mac') await invokeMedia('mlx_output_reveal', { path: item.localPath })
    else await backendCall('reveal_comfy_output', { filename: item.filename, subfolder: item.subfolder ?? '' })
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}
