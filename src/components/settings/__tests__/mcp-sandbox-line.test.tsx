/**
 * @vitest-environment jsdom
 *
 * Settings, Agent, MCP Servers (314-MCPSANDBOX): while the agent sandbox is
 * on, each command server says where it runs and carries one switch, "Run
 * outside the sandbox". With the sandbox off (or on Windows, which has none)
 * the row looks as before. The switch asks Rust, which asks the user in a
 * window of the system; a running server picks a change up by reconnecting.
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
const exemptCalls: { id: string; exempt: boolean }[] = []
const forgotten: string[] = []
const connects: string[] = []
const disconnects: string[] = []

vi.mock('../../../api/mcp/stdio-sandbox', () => ({
  mcpRoute: async () => info,
  setMcpSandboxExempt: async (server: MCPServerConfig, exempt: boolean) => {
    exemptCalls.push({ id: server.id, exempt })
    if (exempt && !dialogSaysYes) return info
    info = { ...info, exempt, route: exempt ? 'shell' : 'sandbox' }
    return info
  },
  forgetMcpSandboxExempt: async (server: MCPServerConfig) => { forgotten.push(server.id) },
}))

vi.mock('../../../api/mcp/external-client', () => ({
  MCPExternalClient: class {
    private config: MCPServerConfig
    constructor(config: MCPServerConfig) { this.config = config }
    async connect(): Promise<MCPToolDefinition[]> {
      connects.push(this.config.id)
      return []
    }
    async disconnect() { disconnects.push(this.config.id) }
    async callTool() { return '' }
  },
}))

const { MCPServerSettings } = await import('../MCPServerSettings')
const { useMCPStore } = await import('../../../stores/mcpStore')

const stdio: MCPServerConfig = { id: 'sb1', name: 'files', command: 'npx', args: ['-y', 'fs'], enabled: true }
const viaUrl: MCPServerConfig = { id: 'sb2', name: 'remote', transport: 'http', url: 'http://localhost:8000/mcp', command: '', args: [], enabled: true }
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })

beforeEach(() => {
  info = { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false }
  dialogSaysYes = true
  for (const a of [exemptCalls, forgotten, connects, disconnects]) a.length = 0
  useMCPStore.setState({ servers: [stdio, viaUrl], connectedServers: [], serverTools: {} })
})
afterEach(() => cleanup())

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

  it('the switch asks Rust, and a connected server reconnects to run outside', async () => {
    info = { route: 'sandbox', sandboxOn: true, exempt: false, blockNetwork: false }
    useMCPStore.setState({ connectedServers: [] })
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
    expect(disconnects).toEqual(['sb1'])
    expect(connects).toEqual(['sb1', 'sb1'])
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
