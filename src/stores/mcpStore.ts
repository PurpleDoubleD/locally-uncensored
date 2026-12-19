import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { safeJSONStorage } from '../lib/storage-quota'
import type { MCPServerConfig, MCPToolDefinition } from '../api/mcp/types'

interface MCPState {
  servers: MCPServerConfig[]
  connectedServers: string[]
  serverTools: Record<string, MCPToolDefinition[]>
  /** Why the last connect of a server failed, one sentence; not persisted. */
  serverErrors: Record<string, string>
  /** Servers whose connect is still in its handshake; not persisted. */
  connecting: string[]
  /** What a connecting server is busy with (uvx or npx fetching it); not persisted. */
  progress: Record<string, string>

  // CRUD
  addServer: (server: MCPServerConfig) => void
  updateServer: (id: string, updates: Partial<MCPServerConfig>) => void
  removeServer: (id: string) => void

  // Connection state
  setConnected: (id: string, connected: boolean) => void
  setServerTools: (id: string, tools: MCPToolDefinition[]) => void
  clearServerTools: (id: string) => void
  /** Set (or with null clear) the sentence the server row shows. */
  setServerError: (id: string, error: string | null) => void
  setConnecting: (id: string, on: boolean) => void
  setProgress: (id: string, note: string | null) => void
}

export const useMCPStore = create<MCPState>()(
  persist(
    (set) => ({
      servers: [],
      connectedServers: [],
      serverTools: {},
      serverErrors: {},
      connecting: [],
      progress: {},

      addServer: (server) =>
        set((state) => ({ servers: [...state.servers, server] })),

      updateServer: (id, updates) =>
        set((state) => ({
          servers: state.servers.map((s) => (s.id === id ? { ...s, ...updates } : s)),
        })),

      removeServer: (id) =>
        set((state) => ({
          servers: state.servers.filter((s) => s.id !== id),
          connectedServers: state.connectedServers.filter((s) => s !== id),
          serverTools: Object.fromEntries(
            Object.entries(state.serverTools).filter(([k]) => k !== id)
          ),
          serverErrors: Object.fromEntries(
            Object.entries(state.serverErrors).filter(([k]) => k !== id)
          ),
        })),

      setConnected: (id, connected) =>
        set((state) => ({
          connectedServers: connected
            ? [...state.connectedServers.filter((s) => s !== id), id]
            : state.connectedServers.filter((s) => s !== id),
        })),

      setServerTools: (id, tools) =>
        set((state) => ({ serverTools: { ...state.serverTools, [id]: tools } })),

      clearServerTools: (id) =>
        set((state) => {
          const { [id]: _, ...rest } = state.serverTools
          return { serverTools: rest }
        }),

      setServerError: (id, error) =>
        set((state) => {
          const { [id]: _, ...rest } = state.serverErrors
          return { serverErrors: error ? { ...rest, [id]: error } : rest }
        }),

      setConnecting: (id, on) =>
        set((state) => ({
          connecting: on
            ? [...state.connecting.filter((x) => x !== id), id]
            : state.connecting.filter((x) => x !== id),
        })),

      setProgress: (id, note) =>
        set((state) => {
          const { [id]: _, ...rest } = state.progress
          return { progress: note ? { ...rest, [id]: note } : rest }
        }),
    }),
    {
      name: 'locally-uncensored-mcp-servers',
      storage: safeJSONStorage(),
      partialize: (state) => ({
        servers: state.servers,
      }),
    }
  )
)
