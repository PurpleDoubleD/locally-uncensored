// The app window in fullscreen, for the large view of the gallery (3.1.4,
// Discord 23.11.2026: "fullscreen"). The large view already covers the window;
// this takes the window itself to the whole screen, without its frame and the
// system bars. Tauri's own window call on the desktop (capability
// core:window:allow-set-fullscreen), the Fullscreen API in a browser.

import { isTauri } from '../api/backend'

export async function setWindowFullscreen(on: boolean): Promise<void> {
  try {
    if (isTauri()) {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      await getCurrentWindow().setFullscreen(on)
      return
    }
    if (typeof document === 'undefined') return
    if (on && !document.fullscreenElement) await document.documentElement.requestFullscreen?.()
    else if (!on && document.fullscreenElement) await document.exitFullscreen?.()
  } catch {
    // A window that cannot go fullscreen stays as it is.
  }
}
