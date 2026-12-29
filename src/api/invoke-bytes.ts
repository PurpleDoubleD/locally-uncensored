/**
 * A Tauri command that takes a file's bytes.
 *
 * Bytes can only travel raw over Tauri's `ipc:` address. The app's CSP lets
 * that through on Windows (`http://ipc.localhost`); on the Mac and on Linux
 * the address is `ipc://localhost`, which the CSP blocks. Tauri then falls
 * back to messages and turns the bytes into a JSON list of numbers, which the
 * commands turned down as "not a video" (A191). So the bytes go as base64 there.
 * Rust: `clip_of` in src-tauri/src/commands/video_last_frame.rs.
 */
import { isWindows } from './backend'

export async function invokeWithBytes<T>(command: string, file: Blob, headers?: Record<string, string>): Promise<T> {
  const core = await import('@tauri-apps/api/core')
  const options = headers && { headers }
  if (isWindows()) return core.invoke<T>(command, new Uint8Array(await file.arrayBuffer()), options)
  return core.invoke<T>(command, { b64: await base64Of(file) }, options)
}

function base64Of(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '')
    reader.onerror = () => reject(new Error('This video could not be read from the disk.'))
    reader.readAsDataURL(file)
  })
}
