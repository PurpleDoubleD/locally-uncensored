/**
 * "Connect" to a ComfyUI that is already on this computer (A187).
 *
 * The onboarding and Settings show the same path field, and each called
 * `set_comfyui_path` its own way. Both dropped the backend's reason: Tauri
 * rejects with a plain string, the screens only read `Error` objects, so every
 * wrong folder said "Invalid path". The dev server answers a wrong folder with
 * 200 and `status: 'error'`, which read as success. One call, one answer here;
 * the check itself is Rust's `resolve_comfyui_path`.
 */
import { backendCall } from '../api/backend'
import { detailOf } from './error-text'

export type ComfyConnectResult =
  /** `path` is the folder LU uses now: for a portable outer folder, the ComfyUI inside it. */
  | { ok: true; path: string }
  | { ok: false; reason: string }

export async function connectComfyPath(typed: string): Promise<ComfyConnectResult> {
  const path = typed.trim()
  if (!path) return { ok: false, reason: 'No folder entered yet. Type the folder that holds ComfyUI’s main.py.' }
  try {
    const answer = await backendCall<{ status?: string; path?: string; error?: string } | null>('set_comfyui_path', { path })
    if (answer?.status === 'error') return { ok: false, reason: answer.error || 'LU could not use this folder.' }
    return { ok: true, path: answer?.path || path }
  } catch (e) {
    return { ok: false, reason: detailOf(e) || 'LU could not use this folder.' }
  }
}
