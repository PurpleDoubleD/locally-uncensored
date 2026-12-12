/**
 * 314-MCPSANDBOX: externe MCP-Server in der Agent-Sandbox.
 *
 * Welcher Weg gilt, sagt Rust (`mcp_stdio_route`):
 *
 * - Sandbox aus, keine Sandbox auf dem Rechner (Linux ohne bwrap) oder der Nutzer hat
 *   den Server herausgenommen: der alte Weg über das Shell-Plugin, genau wie
 *   vorher, und kein einziger Aufruf der neuen Startbefehle.
 * - Sandbox an: Rust startet den Server (`mcp_stdio_start`), die Ausgabe kommt
 *   über einen Channel, Schreiben und Beenden gehen an Rust. Alles darüber
 *   (Handshake, Anfragen, Abbau) bleibt dasselbe.
 *
 * Lauf: node_modules/.bin/vitest run src/api/mcp/__tests__/mcp-in-der-sandbox.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MCPExternalClient, disconnectAllExternalServers, liveExternalServerCount } from '../external-client'
import { sandboxFailureNote, SANDBOX_SWITCH_HINT, ROUTE_UNKNOWN_MESSAGE, staleRouteNote } from '../stdio-sandbox'
import type { MCPServerConfig } from '../types'

// ── was Rust antwortet ─────────────────────────────────────────────────────

let route: unknown = { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false }
let routeThrows = false
/** Was `agent_sandbox_status` antwortet; 'throws' wirft. */
let status: unknown = { mode: 'off', blockNetwork: false, support: 'seatbelt', note: null }
let calls: { cmd: string; args?: Record<string, unknown> }[] = []
let channel: { onmessage?: (ev: unknown) => void } | null = null
/** Wie der eingesperrte Schein-Server antwortet; null schweigt. */
type Answer = (req: { id?: number; method?: string }) => unknown
const goodAnswer: Answer = (req) => (
  req.method === 'initialize'
    ? { jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05' } }
    : { jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] } }
)
let sandboxedAnswer: Answer = goodAnswer

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    onmessage?: (ev: unknown) => void
    constructor() {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      channel = this
    }
  },
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'log_frontend' || cmd.startsWith('log')) return undefined
    calls.push({ cmd, args })
    if (cmd === 'mcp_stdio_route') {
      if (routeThrows) throw new Error('Command mcp_stdio_route not found')
      return route
    }
    if (cmd === 'agent_sandbox_status') {
      if (status === 'throws') throw new Error('Command agent_sandbox_status not found')
      return status
    }
    if (cmd === 'mcp_stdio_start') return { handle: 7, pid: 4711 }
    if (cmd === 'mcp_stdio_write') {
      for (const line of String(args?.data).split('\n')) {
        if (!line.trim()) continue
        const out = sandboxedAnswer(JSON.parse(line))
        if (out) queueMicrotask(() => channel?.onmessage?.({ event: 'stdout', data: JSON.stringify(out) + '\n' }))
      }
      return undefined
    }
    if (cmd === 'mcp_stdio_kill') return true
    return undefined
  },
}))

// ── der Shell-Fake, gleiche Form wie in external-client.test.ts ────────────

let shellCreates: { program: string; args?: string[] }[] = []

class Emitter {
  private handlers: Record<string, ((data: string) => void)[]> = {}
  on(event: string, fn: (data: string) => void) { (this.handlers[event] ||= []).push(fn) }
  emit(event: string, data = '') { for (const fn of this.handlers[event] || []) fn(data) }
}

class FakeCommand extends Emitter {
  stdout = new Emitter()
  stderr = new Emitter()
  async spawn() {
    return {
      pid: 4242,
      write: async (data: string) => {
        for (const line of data.split('\n')) {
          if (!line.trim()) continue
          const req = JSON.parse(line) as { id?: number; method?: string }
          const out = sandboxedAnswer(req)
          if (out) this.stdout.emit('data', JSON.stringify(out) + '\n')
        }
      },
      kill: async () => {},
    }
  }
}

vi.mock('@tauri-apps/plugin-shell', () => ({
  Command: {
    create: (program: string, args?: string[]) => {
      shellCreates.push({ program, args })
      return new FakeCommand()
    },
  },
}))

const config: MCPServerConfig = {
  id: 'srv-sbx',
  name: 'files',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/Users/u/Notes'],
  enabled: true,
}

function pretendTauri() {
  Object.defineProperty(globalThis, 'window', { value: { __TAURI_INTERNALS__: {} }, writable: true, configurable: true })
}

const started = () => calls.filter((c) => c.cmd === 'mcp_stdio_start')

beforeEach(() => {
  route = { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false }
  routeThrows = false
  status = { mode: 'off', blockNetwork: false, support: 'seatbelt', note: null }
  calls = []
  channel = null
  shellCreates = []
  sandboxedAnswer = goodAnswer
  pretendTauri()
})

afterEach(async () => {
  await disconnectAllExternalServers()
  Reflect.deleteProperty(globalThis, 'window')
})

describe('Sandbox aus: alles wie vorher', () => {
  it('startet über das Shell-Plugin und ruft keinen der neuen Startbefehle', async () => {
    const client = new MCPExternalClient(config)
    const tools = await client.connect()
    expect(tools.map((t) => t.name)).toEqual(['ping'])
    expect(shellCreates).toEqual([{ program: 'npx', args: config.args }])
    expect(started()).toEqual([])
    await client.disconnect()
    expect(calls.map((c) => c.cmd)).not.toContain('mcp_stdio_kill')
    expect(calls.map((c) => c.cmd)).toContain('kill_process_tree')
  })

  it('kann Rust den Weg nicht sagen und ist die Sandbox aus, bleibt es beim alten Weg', async () => {
    routeThrows = true
    await new MCPExternalClient(config).connect()
    expect(shellCreates).toHaveLength(1)
    expect(started()).toEqual([])
    expect(calls.map((c) => c.cmd)).toContain('agent_sandbox_status')
  })

  it('ebenso ohne Sandbox auf dem Rechner (Linux ohne bwrap)', async () => {
    routeThrows = true
    status = { mode: 'workspace', blockNetwork: false, support: 'none', note: 'bubblewrap (bwrap) is not installed. Agent commands run without a sandbox.' }
    await new MCPExternalClient(config).connect()
    expect(shellCreates).toHaveLength(1)
  })

  it('ein herausgenommener Server und ein Rechner ohne Sandbox gehen denselben alten Weg', async () => {
    for (const r of [
      { route: 'shell', sandboxOn: true, exempt: true, blockNetwork: false },
      { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false },
    ]) {
      route = r
      await new MCPExternalClient({ ...config, id: `srv-${shellCreates.length}` }).connect()
    }
    expect(shellCreates).toHaveLength(2)
    expect(started()).toEqual([])
  })

  it('fragt Rust mit Kennung, Befehl, Argumenten und Ordner', async () => {
    await new MCPExternalClient({ ...config, cwd: '/Users/u/project' }).connect()
    expect(calls.find((c) => c.cmd === 'mcp_stdio_route')?.args).toEqual({
      serverId: 'srv-sbx', command: 'npx', args: config.args, cwd: '/Users/u/project',
    })
  })
})

describe('Weg unbekannt bei eingeschalteter Sandbox: kein Start', () => {
  for (const [why, setup] of [
    ['Rust wirft, die Sandbox ist an', () => { routeThrows = true; status = { mode: 'workspace', blockNetwork: false, support: 'seatbelt', note: null } }],
    ['Rust wirft, der Status ist auch nicht lesbar', () => { routeThrows = true; status = 'throws' }],
    ['Rust antwortet Unlesbares, die Sandbox ist an', () => { route = { route: 'maybe' }; status = { mode: 'workspace', support: 'bubblewrap' } }],
    ['Rust antwortet Unlesbares, der Status auch', () => { route = undefined; status = undefined }],
  ] as const) {
    it(why, async () => {
      setup()
      const err = await new MCPExternalClient(config).connect().catch((e: Error) => e)
      expect(String(err)).toContain(ROUTE_UNKNOWN_MESSAGE)
      expect(shellCreates).toEqual([])
      expect(started()).toEqual([])
      expect(liveExternalServerCount()).toBe(0)
    })
  }

  it('der Satz sagt, dass LU nicht starten konnte und was hilft', () => {
    expect(ROUTE_UNKNOWN_MESSAGE).toMatch(/could not tell whether this server belongs in the agent sandbox/)
    expect(ROUTE_UNKNOWN_MESSAGE).toMatch(/reopen LU/)
  })
})

describe('Sandbox an: Rust startet den Server', () => {
  beforeEach(() => {
    route = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
  })

  it('Handshake, Werkzeuge und Aufrufe laufen über Rust, das Shell-Plugin startet nichts', async () => {
    const client = new MCPExternalClient(config)
    const tools = await client.connect()
    expect(tools.map((t) => t.name)).toEqual(['ping'])
    expect(shellCreates).toEqual([])
    const start = started()
    expect(start).toHaveLength(1)
    expect(start[0].args).toMatchObject({ serverId: 'srv-sbx', program: 'npx', args: config.args, cwd: null })
    expect(typeof start[0].args?.page).toBe('string')
    expect(start[0].args?.onEvent).toBe(channel)
    expect(calls.filter((c) => c.cmd === 'mcp_stdio_write').map((c) => c.args?.handle)).toEqual([7, 7])
    expect(liveExternalServerCount()).toBe(1)
  })

  it('Trennen beendet über Rust, nicht über den Baum-Kill der Shell', async () => {
    const client = new MCPExternalClient(config)
    await client.connect()
    await client.disconnect()
    expect(calls.filter((c) => c.cmd === 'mcp_stdio_kill').map((c) => c.args)).toEqual([{ handle: 7 }])
    expect(calls.map((c) => c.cmd)).not.toContain('kill_process_tree')
    expect(liveExternalServerCount()).toBe(0)
  })

  it('der Abbau beim Seitenende erreicht auch den eingesperrten Server', async () => {
    await new MCPExternalClient(config).connect()
    expect(await disconnectAllExternalServers()).toBe(1)
    expect(calls.filter((c) => c.cmd === 'mcp_stdio_kill')).toHaveLength(1)
  })

  it('ein Server, der von selbst endet, meldet sich ab wie beim alten Weg', async () => {
    const gone: string[] = []
    const client = new MCPExternalClient(config, { onExit: (id) => gone.push(id) })
    await client.connect()
    channel?.onmessage?.({ event: 'exit', code: 1, blocked: false })
    expect(gone).toEqual(['srv-sbx'])
    expect(client.isConnected()).toBe(false)
  })

  it('ein Server, den die Sandbox am Start hindert, sagt das mit dem Hinweis auf den Schalter', async () => {
    sandboxedAnswer = (req) => {
      if (req.method === 'initialize') {
        queueMicrotask(() => {
          channel?.onmessage?.({ event: 'stderr', data: 'Error: EPERM: operation not permitted, mkdir \'/Users/u/.cache/x\'\n' })
          channel?.onmessage?.({ event: 'exit', code: 1, blocked: true })
        })
      }
      return null
    }
    const err = await new MCPExternalClient(config).connect().catch((e: Error) => e)
    expect(String(err)).toContain('Server process exited')
    expect(String(err)).toContain('The sandbox may have kept it from starting')
    // Two sentences, not one run together (seen in the Mac run of 27.11.2026).
    expect(String(err)).toContain('Server process exited. The sandbox may have kept it from starting')
    expect(String(err)).toContain('Run outside the sandbox')
  })

  it('mit gesperrtem Netz nennt der Fehler den Cache', async () => {
    route = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: true }
    sandboxedAnswer = (req) => {
      if (req.method === 'initialize') queueMicrotask(() => channel?.onmessage?.({ event: 'exit', code: 1, blocked: false }))
      return null
    }
    const err = await new MCPExternalClient(config).connect().catch((e: Error) => e)
    expect(String(err)).toContain('missing from its sandbox cache')
    expect(String(err)).toContain('Settings > Agent > Agent Permissions')
  })

  it('ein Fehler auf dem alten Weg bekommt keinen Sandbox-Satz', async () => {
    route = { route: 'shell', sandboxOn: true, exempt: true, blockNetwork: true }
    sandboxedAnswer = (req) => (req.method === 'initialize' ? { jsonrpc: '2.0', id: req.id, error: { message: 'nope' } } : null)
    const err = await new MCPExternalClient(config).connect().catch((e: Error) => e)
    expect(String(err)).toContain('nope')
    expect(String(err)).not.toContain('sandbox')
  })
})

describe('die Sätze', () => {
  it('nichts, wenn weder Netz noch Sperre im Spiel sind', () => {
    expect(sandboxFailureNote(false, false)).toBeNull()
    expect(sandboxFailureNote(false, true)).toContain(SANDBOX_SWITCH_HINT)
    expect(sandboxFailureNote(true, false, 'X.')).toMatch(/sandbox cache .* X\.$/)
  })

  it('ein laufender Server, der heute anders starten wuerde, bekommt seinen Satz', () => {
    const inSbx = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false } as const
    const out = { route: 'shell', sandboxOn: true, exempt: true, blockNetwork: false } as const
    expect(staleRouteNote(null, inSbx)).toBeNull()
    expect(staleRouteNote(inSbx, inSbx)).toBeNull()
    expect(staleRouteNote(inSbx, out)).toContain('still runs in the sandbox')
    expect(staleRouteNote(out, inSbx)).toContain('still runs outside the sandbox')
    expect(staleRouteNote(inSbx, { ...inSbx, blockNetwork: true })).toContain('network allowed')
    expect(staleRouteNote({ ...inSbx, blockNetwork: true }, inSbx)).toContain('network blocked')
    // Outside the sandbox the network switch changes nothing for the server.
    expect(staleRouteNote(out, { ...out, blockNetwork: true })).toBeNull()
  })

  it('kein Schlusssatz der Sorte "should work"', () => {
    for (const s of [sandboxFailureNote(true, false), sandboxFailureNote(false, true)]) {
      expect(s).not.toMatch(/should work|hope|let me know/i)
    }
  })
})
