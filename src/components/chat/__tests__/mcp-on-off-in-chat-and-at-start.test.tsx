/**
 * @vitest-environment jsdom
 *
 * GH #363: the saved MCP servers could only be switched on in Settings, and
 * after a restart nobody thought of going there. The Plugins menu of the chat
 * now carries them: one switch for all, one per server when there are several.
 *
 * GH #293: a saved server came up disconnected after every start. A server
 * marked "Connect when LU starts" now connects by itself; one that fails does
 * not hold up the others and stays off with the reason in its Settings row.
 *
 * Only the client is replaced; store, registry, menu and panel are the real ones.
 *
 * Run: npx vitest run src/components/chat/__tests__/mcp-on-off-in-chat-and-at-start.test.tsx
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react'
import type { MCPServerConfig, MCPToolDefinition } from '../../../api/mcp/types'

const started: string[] = []
const stopped: string[] = []
/** Servers whose process does not come up. */
const broken = new Set<string>()

vi.mock('../../../api/mcp/external-client', () => ({
  MCPExternalClient: class {
    private id: string
    constructor(config: MCPServerConfig) { this.id = config.id }
    async connect(): Promise<MCPToolDefinition[]> {
      started.push(this.id)
      if (broken.has(this.id)) throw new Error(`Failed to connect to MCP server "${this.id}": the command was not found`)
      return [{
        name: `${this.id}_ping`, description: 'ping', inputSchema: { type: 'object', properties: {}, required: [] },
        category: 'mcp', source: 'external', serverId: this.id,
      }]
    }
    async disconnect() { stopped.push(this.id) }
    async callTool() { return '' }
  },
}))

const { McpPluginRow, mcpInPlugins, mcpRowLine } = await import('../McpPluginRow')
const { MCPServerSettings } = await import('../../settings/MCPServerSettings')
const { useMCPStore } = await import('../../../stores/mcpStore')
const { toolRegistry } = await import('../../../api/mcp')
const {
  connectMcpServersAtStart, serversToConnectAtStart, AT_START_PREFIX, __resetMcpConnectionsForTests,
} = await import('../../../lib/mcp-connections')

const server = (id: string, extra: Partial<MCPServerConfig> = {}): MCPServerConfig =>
  ({ id, name: `Server ${id}`, command: 'npx', args: ['x'], enabled: true, ...extra })
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
const registered = () => toolRegistry.getAll().map((t) => t.name)
const ids = ['a', 'b', 'c']

beforeEach(() => {
  started.length = 0
  stopped.length = 0
  broken.clear()
  __resetMcpConnectionsForTests()
  useMCPStore.setState({ servers: [], connectedServers: [], serverTools: {}, serverErrors: {}, connecting: [], progress: {} })
})
afterEach(() => {
  cleanup()
  for (const id of ids) toolRegistry.unregisterServer(id)
})

describe('GH #363: MCP servers on and off in the Plugins menu', () => {
  it('stands where its tools go (Agent, Code) and only with a saved server', () => {
    expect(mcpInPlugins(2, true)).toBe(true)
    expect(mcpInPlugins(0, true)).toBe(false)
    expect(mcpInPlugins(2, false)).toBe(false)
  })

  it('one switch connects every saved server and disconnects them again', async () => {
    useMCPStore.setState({ servers: [server('a'), server('b')] })
    render(<McpPluginRow />)
    expect(screen.getByTestId('plugins-mcp').textContent).toContain('0 of 2 on')
    fireEvent.click(screen.getByTestId('plugins-mcp-switch'))
    await flush()
    expect(started.sort()).toEqual(['a', 'b'])
    expect(useMCPStore.getState().connectedServers.sort()).toEqual(['a', 'b'])
    expect(registered()).toEqual(expect.arrayContaining(['a_ping', 'b_ping']))
    expect(screen.getByTestId('plugins-mcp').textContent).toContain('2 of 2 on')

    fireEvent.click(screen.getByTestId('plugins-mcp-switch'))
    await flush()
    expect(stopped.sort()).toEqual(['a', 'b'])
    expect(useMCPStore.getState().connectedServers).toEqual([])
    expect(registered()).not.toContain('a_ping')
  })

  it('a single server is switched on its own, the other stays off', async () => {
    useMCPStore.setState({ servers: [server('a'), server('b')] })
    render(<McpPluginRow />)
    fireEvent.click(screen.getByTestId('plugins-mcp-server-switch-b'))
    await flush()
    expect(started).toEqual(['b'])
    expect(useMCPStore.getState().connectedServers).toEqual(['b'])
    expect(screen.getByTestId('plugins-mcp-switch').getAttribute('aria-pressed')).toBe('true')
  })

  it('what the menu connects, the Settings panel shows as connected, and its Disconnect stops it', async () => {
    useMCPStore.setState({ servers: [server('a')] })
    render(<><McpPluginRow /><MCPServerSettings /></>)
    fireEvent.click(screen.getByTestId('plugins-mcp-switch'))
    await flush()
    const off = screen.getByTitle('Disconnect')
    fireEvent.click(off)
    await flush()
    expect(stopped).toEqual(['a'])
    expect(useMCPStore.getState().connectedServers).toEqual([])
  })

  it('a server that does not come up says so in the menu', async () => {
    broken.add('a')
    useMCPStore.setState({ servers: [server('a')] })
    render(<McpPluginRow />)
    fireEvent.click(screen.getByTestId('plugins-mcp-switch'))
    await flush()
    expect(screen.getByTestId('plugins-mcp').textContent).toContain('not connected')
  })

  it('the short line', () => {
    expect(mcpRowLine(0, 1, 0)).toBe('off')
    expect(mcpRowLine(1, 3, 0)).toBe('1 of 3 on')
    expect(mcpRowLine(1, 3, 1)).toBe('connecting…')
  })
})

describe('GH #293: connect saved servers when LU starts', () => {
  it('connects only the servers marked for it', async () => {
    useMCPStore.setState({ servers: [server('a', { autoConnect: true }), server('b'), server('c', { autoConnect: true })] })
    expect(serversToConnectAtStart(useMCPStore.getState().servers).map((s) => s.id)).toEqual(['a', 'c'])
    await connectMcpServersAtStart()
    expect(started.sort()).toEqual(['a', 'c'])
    expect(useMCPStore.getState().connectedServers.sort()).toEqual(['a', 'c'])
  })

  it('a server that fails does not stop the others and stays off with the reason in its row', async () => {
    broken.add('a')
    useMCPStore.setState({ servers: [server('a', { autoConnect: true }), server('b', { autoConnect: true })] })
    await connectMcpServersAtStart()
    expect(useMCPStore.getState().connectedServers).toEqual(['b'])
    expect(useMCPStore.getState().serverErrors.a).toBe(`${AT_START_PREFIX} the command was not found`)
    render(<MCPServerSettings />)
    expect(screen.getByTestId('mcp-row-error').textContent).toBe(`${AT_START_PREFIX} the command was not found`)
  })

  it('runs once per app start', async () => {
    useMCPStore.setState({ servers: [server('a', { autoConnect: true })] })
    await connectMcpServersAtStart()
    await connectMcpServersAtStart()
    expect(started).toEqual(['a'])
  })

  it('the switch in the Settings row keeps the choice per server', () => {
    useMCPStore.setState({ servers: [server('a'), server('b')] })
    render(<MCPServerSettings />)
    const boxes = screen.getAllByTestId('mcp-auto-connect').map((l) => l.querySelector('input') as HTMLInputElement)
    expect(boxes.map((b) => b.checked)).toEqual([false, false])
    fireEvent.click(boxes[1])
    expect(useMCPStore.getState().servers.map((s) => s.autoConnect === true)).toEqual([false, true])
  })

  it('the choice is saved with the server, the connection state is not', () => {
    const persisted = useMCPStore.persist.getOptions().partialize?.({
      ...useMCPStore.getState(), servers: [server('a', { autoConnect: true })], connectedServers: ['a'],
    }) as { servers: MCPServerConfig[]; connectedServers?: string[] }
    expect(persisted.servers[0].autoConnect).toBe(true)
    expect(persisted.connectedServers).toBeUndefined()
  })

  it('App starts it at boot without waiting for it', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const app = readFileSync(resolve(__dirname, '../../../App.tsx'), 'utf8')
    expect(app).toMatch(/void import\('\.\/lib\/mcp-connections'\)\.then\(\(\{ connectMcpServersAtStart \}\) => connectMcpServersAtStart\(\)\)/)
  })
})
