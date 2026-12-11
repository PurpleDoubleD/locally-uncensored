/**
 * @vitest-environment jsdom
 *
 * A136 Punkt 8 (David, 11.12.2026, Windows 3.1.6): im Agent-Chat den Ordner
 * wechseln oder ein Repo hinzufuegen, und nichts aendert sich.
 *
 * Vorher: der Lauf nahm den Ordner einmal beim Start und hielt ihn fest, das
 * Modell erfuhr nichts, und jedes Werkzeug ging mit dem Hauptordner allein als
 * Wurzel hinaus, also lehnte Rust jeden Pfad im hinzugefuegten Repo ab.
 *
 * Durch das echte `useAgentChat().sendAgentMessage`, nur das Netz ist ersetzt.
 *
 * Lauf: npx vitest run src/hooks/__tests__/der-ordnerwechsel-gilt-im-laufenden-chat-a136.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('../../api/cloud/supabase', () => ({ getAccessToken: async () => 'session-token-abc' }))
vi.mock('../../api/rag', () => ({
  retrieveContext: async () => ({ context: { chunks: [], query: '', documentIds: [] }, scoredChunks: [] }),
  generateEmbeddings: async () => [[0.1, 0.2]],
}))
vi.mock('../../lib/ttsBridge', () => ({ autoSpeak: () => {} }))
vi.mock('../../api/vram-handoff', () => ({ requestGenerationCancel: () => {} }))
vi.mock('../useMemory', () => ({
  useMemory: () => ({ extractAndSave: async () => {} }),
  extractMemoriesFromPair: async () => {},
}))

import { useAgentChat } from '../useAgentChat'
import { useChatStore } from '../../stores/chatStore'
import { useModelStore } from '../../stores/modelStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useProviderStore } from '../../stores/providerStore'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useAgentLoopStore } from '../../stores/agentLoopStore'
import { useGenerationStore } from '../../stores/generationStore'
import { useTodoStore } from '../../stores/todoStore'
import { useToolAuditStore } from '../../stores/toolAuditStore'
import { useChatNoticeStore } from '../../stores/chatNoticeStore'
import { DEFAULT_SETTINGS } from '../../lib/constants'
import { __resetRunStopsForTests } from '../../lib/run-stop'
import { toolRegistry, registerBuiltinTools } from '../../api/mcp'

const MODEL = 'lu-cloud::zai-org/GLM-5.3'
const OLD = 'C:\\Users\\david\\alt'
const NEW = 'D:\\code\\neu'
const EXTRA = 'D:\\code\\repo-b'

const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
const stream = (body: string) => new Response(body + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
const callOf = (id: string, name: string, args: unknown) => stream(
  sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] }) +
  sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
)
const text = (t: string) => stream(sse({ choices: [{ delta: { content: t } }] }))

interface FsCall { route: string; path?: string; workingDirectory?: string }
let fsCalls: FsCall[] = []
let modelBodies: string[] = []
/** Was das Modell in Runde n antwortet; `onRound` laeuft, waehrend es "denkt". */
let rounds: Response[] = []
let onRound: (n: number) => void = () => {}
let onFs: (c: FsCall) => void = () => {}

function seed(): string {
  const convId = useChatStore.getState().createConversation(MODEL, '')
  useChatStore.getState().setActiveConversation(convId)
  useAgentModeStore.getState().setAgentModeActive(convId, true)
  useAgentModeStore.getState().setWorkspace(convId, { kind: 'folder', path: OLD, extraPaths: [] })
  return convId
}

beforeEach(() => {
  fsCalls = []
  modelBodies = []
  rounds = []
  onRound = () => {}
  onFs = () => {}
  registerBuiltinTools(toolRegistry)
  __resetRunStopsForTests()
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useAgentTaskStore.setState({ byConv: {} })
  useAgentLoopStore.setState({ loops: {} })
  useGenerationStore.setState({ generating: {}, aborters: {}, runs: {} })
  useAgentModeStore.setState({ agentModeActive: {}, workspaces: {}, workspaceSlugs: {} })
  useTodoStore.setState({ byConversation: {}, updatedAt: {} })
  useToolAuditStore.setState({ entries: {} })
  useChatNoticeStore.getState().clear()
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appMode: 'cloud', cavemanMode: 'off' } })
  useProviderStore.setState((s) => ({
    providers: { ...s.providers, 'lu-cloud': { ...s.providers['lu-cloud'], enabled: true } },
  }))
  useModelStore.setState({ models: [], activeModel: MODEL })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const fs = /\/local-api\/(fs-[a-z-]+)/.exec(url)
    if (fs) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      const entry = { route: fs[1], path: body.path, workingDirectory: body.workingDirectory }
      fsCalls.push(entry)
      onFs(entry)
      if (fs[1] === 'fs-list') return new Response(JSON.stringify({ entries: [{ name: 'main.rs', isDir: false }] }), { status: 200 })
      if (fs[1] === 'fs-read') return new Response(JSON.stringify({ content: 'export const api = 1\n', encoding: 'utf-8' }), { status: 200 })
      return new Response('{}', { status: 200 })
    }
    if (url.includes('/chat/completions')) {
      const n = modelBodies.length
      modelBodies.push(String(init?.body))
      onRound(n)
      return rounds[n] ?? text('done')
    }
    return new Response('{}', { status: 200 })
  })
})
afterEach(() => vi.restoreAllMocks())

const NOTE = 'The user changed where you work.'
const countNote = (body: string) => body.split(NOTE).length - 1

describe('A136 Punkt 8: der Ordnerwechsel gilt im laufenden Chat', () => {
  it('wechselt waehrend des Laufs: das naechste Werkzeug arbeitet im neuen Ordner, das Modell liest es einmal', async () => {
    const convId = seed()
    rounds = [
      callOf('c0', 'file_list', { path: '.' }),
      callOf('c1', 'file_read', { path: 'D:/code/repo-b/src/api.ts' }),
      text('done'),
    ]
    // David klickt, waehrend das Modell die erste Runde schreibt.
    onRound = (n) => {
      if (n === 0) useAgentModeStore.getState().setWorkspace(convId, { kind: 'folder', path: NEW, extraPaths: [EXTRA] })
    }
    const { result } = renderHook(() => useAgentChat())
    await act(async () => { await result.current.sendAgentMessage('list the folder, then read the api in repo-b') })

    // Erste Runde: das Werkzeug geht schon in den neuen Ordner.
    const list = fsCalls.find((c) => c.route === 'fs-list')!
    expect(list.workingDirectory).toBe(NEW)
    // Das Extra-Repo: ein absoluter Pfad darin bekommt SEINE Wurzel, Gross-
    // und Kleinschreibung und Trenner wie unter Windows.
    const read = fsCalls.find((c) => c.route === 'fs-read' && c.path === 'D:/code/repo-b/src/api.ts')!
    expect(read.workingDirectory).toBe(EXTRA)

    // Das Modell erfaehrt es in der naechsten Runde, genau einmal.
    expect(countNote(modelBodies[0])).toBe(0)
    expect(countNote(modelBodies[1])).toBe(1)
    expect(modelBodies[1]).toContain(NEW.replace(/\\/g, '\\\\'))
    expect(modelBodies[1]).toContain(EXTRA.replace(/\\/g, '\\\\'))
    expect(countNote(modelBodies[2])).toBe(1)

    // Der Anfang des Prompts bleibt gleich (Cache, Punkt 2): die Systemnachricht
    // aller drei Runden ist dieselbe.
    const system = (b: string) => JSON.parse(b).messages[0].content
    expect(system(modelBodies[1])).toBe(system(modelBodies[0]))
    expect(system(modelBodies[2])).toBe(system(modelBodies[0]))
  })

  it('derselbe Aufruf nach dem Wechsel laeuft wirklich, im neuen Ordner (kein Wiederholungs-Filter, kein Cache)', async () => {
    // Live am Mac: nach dem Wechsel kam `file_list .` ein zweites Mal, und der
    // Lauf beantwortete es aus dem alten Ordner statt es auszufuehren.
    const convId = seed()
    rounds = [
      callOf('c0', 'file_list', { path: '.' }),
      callOf('c1', 'file_list', { path: '.' }),
      text('done'),
    ]
    // David klickt, nachdem das erste Werkzeug gelaufen ist.
    onFs = (c) => {
      if (c.route === 'fs-list' && c.workingDirectory === OLD) useAgentModeStore.getState().setWorkspace(convId, { kind: 'folder', path: NEW, extraPaths: [] })
    }
    const { result } = renderHook(() => useAgentChat())
    await act(async () => { await result.current.sendAgentMessage('list it twice') })
    const lists = fsCalls.filter((c) => c.route === 'fs-list')
    expect(lists.map((c) => c.workingDirectory)).toEqual([OLD, NEW])
    expect(countNote(modelBodies[1])).toBe(1)
  })

  it('die naechste Nachricht nennt den neuen Ort im Systemhinweis, auch ohne Extra-Repo', async () => {
    const convId = seed()
    const { result } = renderHook(() => useAgentChat())
    await act(async () => { await result.current.sendAgentMessage('hi') })
    expect(JSON.parse(modelBodies[0]).messages[0].content).toContain(`Primary workspace: ${OLD}`)

    useAgentModeStore.getState().setWorkspace(convId, { kind: 'folder', path: NEW, extraPaths: [EXTRA] })
    await act(async () => { await result.current.sendAgentMessage('and now?') })
    const sys = JSON.parse(modelBodies[1]).messages[0].content
    expect(sys).toContain(`- Primary:  ${NEW}`)
    expect(sys).toContain(`- Extra:    ${EXTRA}`)
    expect(sys).toContain('address them by their absolute path')
    expect(sys).not.toContain(OLD)
    // Zwischen zwei Nachrichten braucht es keine Notiz: der Systemhinweis sagt es.
    expect(countNote(modelBodies[1])).toBe(0)
  })

  it('ohne Wechsel kommt keine Notiz, und der Lauf bleibt im alten Ordner', async () => {
    seed()
    rounds = [callOf('c0', 'file_list', { path: '.' }), text('done')]
    const { result } = renderHook(() => useAgentChat())
    await act(async () => { await result.current.sendAgentMessage('list it') })
    expect(fsCalls.find((c) => c.route === 'fs-list')!.workingDirectory).toBe(OLD)
    expect(modelBodies.every((b) => countNote(b) === 0)).toBe(true)
  })

  it('das x mitten im Lauf: zurueck in die Sandbox, sofort, mit einem Satz dazu', async () => {
    const convId = seed()
    rounds = [callOf('c0', 'file_list', { path: '.' }), text('done')]
    onRound = (n) => { if (n === 0) useAgentModeStore.getState().clearWorkspace(convId) }
    const { result } = renderHook(() => useAgentChat())
    await act(async () => { await result.current.sendAgentMessage('list it') })
    expect(fsCalls.find((c) => c.route === 'fs-list')!.workingDirectory).toBeUndefined()
    expect(modelBodies[1]).toContain('own sandbox folder')
  })
})
