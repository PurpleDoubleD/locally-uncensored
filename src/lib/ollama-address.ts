/**
 * An Ollama address as LU can connect to it.
 *
 * OLLAMA_HOST says where Ollama LISTENS. `0.0.0.0` and `::` mean "every
 * interface" there and are no place to connect to (Windows refuses them), and
 * a missing port means 11434. The rules follow Ollama's own reading of the
 * variable (envconfig/config.go, `Host`): without a scheme the port is 11434,
 * with http:// it is 80 and with https:// 443.
 *
 * `saved` is the address from LU's settings. LU itself used to save
 * `http://0.0.0.0` there for OLLAMA_HOST=0.0.0.0, so a listen address without
 * a port gets 11434 in that case.
 *
 * Twin of src-tauri/src/ollama_address.rs. Both run ollama-address-cases.json.
 */
const DEFAULT_BASE = 'http://localhost:11434'
const DEFAULT_PORT = '11434'

/** The loopback address for a listen address, null for any other host. */
function loopbackFor(host: string): string | null {
  if (host === '' || host === '0.0.0.0') return '127.0.0.1'
  // Every spelling of the empty IPv6 address: zeros and colons only.
  if (/^\[[0:]+\]$/.test(host) && host.includes(':')) return '[::1]'
  return null
}

export function ollamaTarget(input: string, from: 'env' | 'saved'): string {
  const raw = (input || '').trim().replace(/^["']+|["']+$/g, '').trim().replace(/\/+$/, '')
  if (!raw) return DEFAULT_BASE
  if (raw === 'ollama.com') return 'https://ollama.com'

  const schemed = /^(https?):\/\/(.*)$/i.exec(raw)
  const scheme = schemed ? schemed[1].toLowerCase() : 'http'
  const rest = schemed ? schemed[2] : raw
  const slash = rest.indexOf('/')
  const authority = slash < 0 ? rest : rest.slice(0, slash)
  const path = slash < 0 ? '' : rest.slice(slash)

  // An IPv6 address may come without brackets; a URL needs them.
  let host = authority
  let port = ''
  if (/^[0-9a-f:.]*:[0-9a-f:.]*:[0-9a-f:.]*$/i.test(authority)) {
    host = `[${authority}]`
  } else {
    const split = /^(.*):([^:\]]*)$/.exec(authority)
    if (split) [, host, port] = split
  }
  // "http://" and "http://:1234" name no host. They stay as they are.
  if (schemed && !host) return `${scheme}://${rest}`

  const loopback = loopbackFor(host)
  if (!port) {
    if (!schemed) port = DEFAULT_PORT
    else if (loopback && scheme === 'http') port = from === 'saved' ? DEFAULT_PORT : '80'
  }
  return `${scheme}://${loopback ?? host}${port ? `:${port}` : ''}${path}`
}
