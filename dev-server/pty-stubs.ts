import type { Connect } from 'vite'
import type { RouteMount } from './routes'

/**
 * The Terminal view opens a shell in the app's Rust process
 * (src-tauri/src/commands/pty.rs). The plain Vite dev server must never grow
 * a way to run a shell for a page, so its routes answer 501 and a sentence.
 */
const PTY_STUB_PATHS = ['/local-api/pty-open', '/local-api/pty-write', '/local-api/pty-resize', '/local-api/pty-close']

export function registerPtyStubs(routes: RouteMount): void {
  const body = JSON.stringify({ error: 'The terminal needs the installed desktop app. Use `npm run tauri:dev` to run it in development.', devModeOnly: true, ok: false })
  const stub: Connect.SimpleHandleFunction = (_req, res) => {
    res.writeHead(501, { 'Content-Type': 'application/json' })
    res.end(body)
  }
  for (const path of PTY_STUB_PATHS) routes.use(path, stub)
}
