// The MCP row of the Plugins menu (GH #363, 3.1.9). The saved MCP servers
// could only be switched on in Settings, and after a restart of the computer
// nobody thought of going there before asking the agent. Here they are on and
// off where the chat is: one switch for all of them, and one per server when
// there are several. What a switch does is the same Connect and Disconnect
// the Settings rows run (lib/mcp-connections.ts); adding and editing servers
// stays in Settings.

import { Server } from 'lucide-react'
import { useMCPStore } from '../../stores/mcpStore'
import { connectMcpServer, disconnectMcpServer, setAllMcpServers } from '../../lib/mcp-connections'
import { PluginRow, PluginSwitch } from './PluginRow'

/** Whether the Plugins menu carries the MCP row: saved servers, and a surface whose tools reach them (Agent or Code). */
export function mcpInPlugins(serverCount: number, agentTools: boolean): boolean {
  return agentTools && serverCount > 0
}

/** The short line after the name. */
export function mcpRowLine(connected: number, total: number, connecting: number): string {
  if (connecting > 0) return 'connecting…'
  if (total === 1) return connected ? 'on' : 'off'
  return `${connected} of ${total} on`
}

export function McpPluginRow() {
  const servers = useMCPStore((s) => s.servers)
  const connectedServers = useMCPStore((s) => s.connectedServers)
  const connecting = useMCPStore((s) => s.connecting)
  const serverErrors = useMCPStore((s) => s.serverErrors)
  const connectedCount = servers.filter((s) => connectedServers.includes(s.id)).length
  const anyOn = connectedCount > 0
  const onlyError = servers.length === 1 && !anyOn && connecting.length === 0 ? serverErrors[servers[0].id] : undefined
  return (
    <div data-testid="plugins-mcp-group">
      <PluginRow
        testId="plugins-mcp"
        icon={Server}
        onColor="text-orange-400"
        name="MCP servers"
        line={onlyError ? <span className="text-red-400" title={onlyError}>not connected</span> : mcpRowLine(connectedCount, servers.length, connecting.length)}
        on={anyOn}
        onToggle={() => { void setAllMcpServers(!anyOn) }}
        switchLabel="MCP servers"
        switchTestId="plugins-mcp-switch"
        switchTitle={anyOn ? 'Disconnect every MCP server' : 'Connect every saved MCP server'}
      />
      {servers.length > 1 && (
        <div className="px-2.5 pb-1.5 space-y-0.5" data-testid="plugins-mcp-servers">
          {servers.map((server) => {
            const on = connectedServers.includes(server.id)
            const busy = connecting.includes(server.id)
            const error = !on && !busy ? serverErrors[server.id] : undefined
            return (
              <div key={server.id} className="flex items-center justify-between gap-2 pl-4" data-testid="plugins-mcp-server" title={error}>
                <span className="t-micro text-gray-500 truncate">{server.name}</span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {busy && <span className="t-micro text-gray-400">connecting…</span>}
                  {error && <span className="t-micro text-red-400">not connected</span>}
                  <PluginSwitch
                    on={on || busy}
                    onToggle={() => { void (on || busy ? disconnectMcpServer(server.id) : connectMcpServer(server)) }}
                    label={server.name}
                    title={on ? `Disconnect ${server.name}` : `Connect ${server.name}`}
                    testId={`plugins-mcp-server-switch-${server.id}`}
                  />
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
