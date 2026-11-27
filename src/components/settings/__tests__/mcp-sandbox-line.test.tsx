/**
 * @vitest-environment jsdom
 *
 * Settings, Agent, MCP Servers (314-MCPSANDBOX): while the agent sandbox is
 * on, each command server says where it runs and carries one switch, "Run
 * outside the sandbox". With the sandbox off (or on Windows, which has none)
 * the row looks as before. The switch asks Rust, which asks the user in a
 * window of the system. A running server is not restarted from here: when
 * the sandbox, its network switch or the exception changes, its row says that
 * it still runs the way it started until its Reconnect button restarts it.
 *
 * Run: node_modules/.bin/vitest run src/components/settings/__tests__/mcp-sandbox-line.test.tsx
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement } from 'react'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import type { MCPServerConfig, MCPToolDefinition } from '../../../api/mcp/types'
import type { McpRouteInfo } from '../../../api/mcp/stdio-sandbox'

let info: McpRouteInfo = { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false }
/** What the system window answers: true lets the server out. */
let dialogSaysYes = true
let routeFails = false
/** Rust's answer when it cannot ask (Linux without zenity). */
let noSystemWindow: string | null = null
const exemptCalls: { id: string; exempt: boolean }[] = []
const forgotten: string[] = []
const connects: string[] = []
const disconnects: string[] = []

vi.mock('../../../api/mcp/stdio-sandbox', async (importOriginal) => ({
  // The sentences are the real ones.
  staleRouteNote: (await importOriginal<typeof import('../../../api/mcp/stdio-sandbox')>()).staleRouteNote,
  mcpRoute: async () => {
    if (routeFails) throw new Error('LU could not tell')
    return info
  },
  setMcpSandboxExempt: async (server: MCPServerConfig, exempt: boolean) => {
    exemptCalls.push({ id: server.id, exempt })
    if (exempt && noSystemWindow) throw noSystemWindow
    if (exempt && !dialogSaysYes) return info
    info = { ...info, exempt, route: exempt ? 'shell' : 'sandbox' }
    return info
  },
  forgetMcpSandboxExempt: async (server: MCPServerConfig) => { forgotten.push(server.id) },
}))

vi.mock('../../../api/mcp/external-client', () => ({
  MCPExternalClient: class {
    private config: MCPServerConfig
    private started: McpRouteInfo | null = null
    constructor(config: MCPServerConfig) { this.config = config }
    async connect(): Promise<MCPToolDefinition[]> {
      connects.push(this.config.id)
      this.started = { ...info }
      return []
    }
    startedRoute() { return this.started }
    async disconnect() { disconnects.push(this.config.id) }
    async callTool() { return '' }
  },
}))

const { MCPServerSettings, SANDBOX_LINE_REFRESH_MS } = await import('../MCPServerSettings')
const { useMCPStore } = await import('../../../stores/mcpStore')

const stdio: MCPServerConfig = { id: 'sb1', name: 'files', command: 'npx', args: ['-y', 'fs'], enabled: true }
const viaUrl: MCPServerConfig = { id: 'sb2', name: 'remote', transport: 'http', url: 'http://localhost:8000/mcp', command: '', args: [], enabled: true }
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })

beforeEach(() => {
  info = { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false }
  dialogSaysYes = true
  routeFails = false
  noSystemWindow = null
  for (const a of [exemptCalls, forgotten, connects, disconnects]) a.length = 0
  useMCPStore.setState({ servers: [stdio, viaUrl], connectedServers: [], serverTools: {} })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
/** One more round of the row's own asking. */
const nextAsk = () => act(async () => { await vi.advanceTimersByTimeAsync(SANDBOX_LINE_REFRESH_MS) })

describe('the sandbox line of an MCP server', () => {
  it('is not there while the sandbox is off or the machine has none', async () => {
    render(createElement(MCPServerSettings))
    await flush()
    expect(screen.queryByTestId('mcp-sandbox-line')).toBeNull()
    expect(screen.queryByText('Run outside the sandbox')).toBeNull()
  })

  it('says the server runs in the sandbox, on command servers only', async () => {
    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    render(createElement(MCPServerSettings))
    await flush()
    expect(screen.getAllByTestId('mcp-sandbox-line')).toHaveLength(1)
    expect(screen.getByText('Runs in the sandbox')).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Run outside the sandbox' }) as HTMLInputElement).checked).toBe(false)
  })

  it('the switch asks Rust; a running server keeps its way and its row says so until Reconnect', async () => {
    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    render(createElement(MCPServerSettings))
    await flush()
    fireEvent.click(screen.getAllByTitle('Connect')[0])
    await flush()
    expect(connects).toEqual(['sb1'])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Run outside the sandbox' }))
    await flush()
    expect(exemptCalls).toEqual([{ id: 'sb1', exempt: true }])
    expect(screen.getByText('Runs outside the sandbox')).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Run outside the sandbox' }) as HTMLInputElement).checked).toBe(true)
    // Nothing restarted behind the user's back (a tool call could be running).
    expect(disconnects).toEqual([])
    expect(screen.getByTestId('mcp-sandbox-stale').textContent).toBe('This server still runs in the sandbox until you reconnect it.')
    fireEvent.click(screen.getByTitle('Reconnect'))
    await flush()
    expect(disconnects).toEqual(['sb1'])
    expect(connects).toEqual(['sb1', 'sb1'])
    expect(screen.queryByTestId('mcp-sandbox-stale')).toBeNull()
  })

  it('a sandbox turned off or on elsewhere shows on the row of a running server', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    useMCPStore.setState({ servers: [{ ...stdio, id: 'sb4' }] })
    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    render(createElement(MCPServerSettings))
    await flush()
    fireEvent.click(screen.getByTitle('Connect'))
    await flush()
    expect(screen.queryByTestId('mcp-sandbox-stale')).toBeNull()

    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: true }
    await nextAsk()
    expect(screen.getByTestId('mcp-sandbox-stale').textContent).toBe('This server still runs with the network allowed until you reconnect it.')

    info = { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false }
    await nextAsk()
    expect(screen.queryByText('Run outside the sandbox')).toBeNull()
    expect(screen.getByTestId('mcp-sandbox-stale').textContent).toBe('This server still runs in the sandbox until you reconnect it.')

    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    await nextAsk()
    expect(screen.queryByTestId('mcp-sandbox-stale')).toBeNull()
  })

  it('a server started the old way says so once the sandbox is turned on', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    useMCPStore.setState({ servers: [{ ...stdio, id: 'sb5' }] })
    render(createElement(MCPServerSettings))
    await flush()
    fireEvent.click(screen.getByTitle('Connect'))
    await flush()
    expect(screen.queryByTestId('mcp-sandbox-line')).toBeNull()
    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    await nextAsk()
    expect(screen.getByTestId('mcp-sandbox-stale').textContent).toBe('This server still runs outside the sandbox until you reconnect it.')
    expect(disconnects).toEqual([])
  })

  it('a row whose way Rust cannot tell shows no switch', async () => {
    routeFails = true
    render(createElement(MCPServerSettings))
    await flush()
    expect(screen.queryByTestId('mcp-sandbox-line')).toBeNull()
  })

  it('a No in the system window changes nothing and restarts nothing', async () => {
    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    dialogSaysYes = false
    // Ids are fresh per test: the panel keeps its clients at module level.
    useMCPStore.setState({ servers: [{ ...stdio, id: 'sb3' }] })
    render(createElement(MCPServerSettings))
    await flush()
    fireEvent.click(screen.getAllByTitle('Connect')[0])
    await flush()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Run outside the sandbox' }))
    await flush()
    expect(screen.getByText('Runs in the sandbox')).toBeTruthy()
    expect(exemptCalls).toEqual([{ id: 'sb3', exempt: true }])
    expect(disconnects).toEqual([])
    expect(connects).toEqual(['sb3'])
  })

  // Linux run 27.11.2026: without zenity the question could not be asked,
  // the switch sprang back and the row said nothing.
  it('says why when the system window cannot be shown, and the next try clears it', async () => {
    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    noSystemWindow = 'LU asks this in a system window, and on Linux that window needs the program zenity, which is not installed here. Nothing was changed.'
    useMCPStore.setState({ servers: [{ ...stdio, id: 'sb5' }] })
    render(createElement(MCPServerSettings))
    await flush()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Run outside the sandbox' }))
    await flush()
    expect(screen.getByTestId('mcp-sandbox-refused').textContent).toBe(noSystemWindow)
    expect(screen.getByText('Runs in the sandbox')).toBeTruthy()
    noSystemWindow = null
    fireEvent.click(screen.getByRole('checkbox', { name: 'Run outside the sandbox' }))
    await flush()
    expect(screen.queryByTestId('mcp-sandbox-refused')).toBeNull()
    expect(screen.getByText('Runs outside the sandbox')).toBeTruthy()
  })

  it('a removed server leaves no exception behind', async () => {
    render(createElement(MCPServerSettings))
    await flush()
    const removes = screen.getAllByTitle('Remove server')
    fireEvent.click(removes[0])
    await flush()
    fireEvent.click(screen.getAllByTitle('Remove server')[0])
    await flush()
    expect(forgotten).toEqual(['sb1'])
  })
})
