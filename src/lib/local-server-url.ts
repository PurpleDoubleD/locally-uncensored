/**
 * Addresses of a server on this computer, for the Preview view of the right
 * panel. Only this computer: a page from the internet is opened in the
 * browser, the window's own policy does not load one in a frame.
 */
import { stripAnsi } from './tool-call-title'

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i

/** What a person types ("5173", "localhost:3000/about", a full address) as an
 *  address on this computer, or null. */
export function localServerUrl(typed: string): string | null {
  const text = typed.trim()
  if (!text) return null
  const full = /^\d{2,5}(\/|$)/.test(text) ? `http://localhost:${text}` : /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let url: URL
  try { url = new URL(full) } catch { return null }
  if (url.protocol !== 'http:' || url.username || url.password || !LOCAL_HOST.test(url.hostname)) return null
  // Servers print 0.0.0.0 for "every address"; a page is asked for on localhost.
  if (url.hostname === '0.0.0.0' || url.hostname === '[::1]') url.hostname = 'localhost'
  return url.href
}

/** The servers a command announced in its output ("Local: http://localhost:5173/"),
 *  each once, the newest last. */
export function serversIn(output: string): string[] {
  const out: string[] = []
  for (const m of stripAnsi(output).matchAll(/http:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{2,5}[^\s"'<>)\]]*/gi)) {
    const url = localServerUrl(m[0].replace('[::]', '[::1]').replace(/[.,;:]+$/, ''))
    if (url && !out.includes(url)) out.push(url)
  }
  return out
}
