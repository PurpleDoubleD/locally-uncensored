/**
 * A Tauri command that takes a file's bytes.
 *
 * Bytes can only travel raw over Tauri's `ipc:` address. The app's CSP lets
 * that through on Windows (`http://ipc.localhost`); on the Mac and on Linux
 * the address is `ipc://localhost`, which the CSP blocks. Tauri then falls
 * back to messages and turns the bytes into a JSON list of numbers, which the
 * commands turned down as "not a video" (A191) or "not a 3D model" (Blender).
 * So the bytes go as base64 there. Rust: src-tauri/src/commands/ipc_bytes.rs.
 */
import { isWindows } from './backend'

export async function invokeWithBytes<T>(command: string, file: Blob | Uint8Array, headers?: Record<string, string>): Promise<T> {
  const core = await import('@tauri-apps/api/core')
  const options = headers && { headers }
  if (isWindows()) return core.invoke<T>(command, file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : file, options)
  return core.invoke<T>(command, { b64: await base64Of(file instanceof Blob ? file : new Blob([file as BlobPart])) }, options)
}

function base64Of(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '')
    reader.onerror = () => reject(new Error('This file could not be read.'))
    reader.readAsDataURL(file)
  })
}
