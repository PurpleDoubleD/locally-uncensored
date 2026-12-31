/**
 * The right panel's state (4.0.0): what is kept, what the old columns hand
 * over, and the limits of the drag.
 *
 * Run: npx vitest run src/stores/__tests__/sidePanelStore.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const memory = vi.hoisted(() => {
  const map = new Map<string, string>()
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size },
  }
  const g = globalThis as unknown as { window?: { localStorage: typeof storage }; localStorage?: typeof storage }
  g.localStorage = storage
  g.window = { ...(g.window ?? {}), localStorage: storage }
  return storage
})

const load = async () => {
  vi.resetModules()
  const ui = await import('../uiStore')
  const panel = await import('../sidePanelStore')
  return { ...ui, ...panel }
}
const stored = () => JSON.parse(memory.getItem('lu-side-panel') ?? 'null')?.state

beforeEach(() => memory.clear())

describe('coming from the old columns', () => {
  it('takes the dragged width and the folded state of the Explorer, and keeps them', async () => {
    memory.setItem('locally-uncensored-ui', JSON.stringify({ version: 1, state: { sidebarOpen: true, explorerWidth: 410, explorerCollapsed: true } }))
    const first = await load()
    expect(first.useSidePanelStore.getState()).toMatchObject({ width: 410, open: { code: false, chat: false } })
    // The UI store forgets the old fields with its next write; the panel must
    // have them on disk by then.
    first.useUIStore.getState().toggleSidebar()
    expect(JSON.parse(memory.getItem('locally-uncensored-ui')!).state).not.toHaveProperty('explorerWidth')
    const second = await load()
    expect(second.useSidePanelStore.getState()).toMatchObject({ width: 410, open: { code: false } })
  })

  it('the old default width was no wish', async () => {
    memory.setItem('locally-uncensored-ui', JSON.stringify({ version: 1, state: { explorerWidth: 280, explorerCollapsed: false } }))
    const { useSidePanelStore, PANEL_DEFAULT_WIDTH } = await load()
    expect(useSidePanelStore.getState().width).toBe(PANEL_DEFAULT_WIDTH)
  })

  it('a fresh installation: open in Code, closed in a chat', async () => {
    const { useSidePanelStore } = await load()
    expect(useSidePanelStore.getState().open).toEqual({ code: true, chat: false })
  })
})

describe('what is written down', () => {
  it('exactly the width, open and the tab, never what a tab points at', async () => {
    const { useSidePanelStore } = await load()
    useSidePanelStore.getState().showFile('code', 'c1', 'src/a.ts', 12)
    useSidePanelStore.getState().showPreview('chat', 'c1', { kind: 'server', url: 'http://localhost:5173/' })
    expect(Object.keys(stored()).sort()).toEqual(['open', 'tab', 'width'])
    expect(stored().tab).toEqual({ code: 'files', chat: 'preview' })
  })

  it('a tab this build does not know falls back', async () => {
    memory.setItem('lu-side-panel', JSON.stringify({ version: 1, state: { width: 400, open: { code: true, chat: true }, tab: { code: 'gone', chat: 'documents' } } }))
    const { useSidePanelStore } = await load()
    expect(useSidePanelStore.getState().tab).toEqual({ code: 'files', chat: 'documents' })
  })

  it('a narrow window opens and closes without touching the wide choice', async () => {
    const { useSidePanelStore, useUIStore } = await load()
    useUIStore.setState({ viewportWidth: 400 })
    useSidePanelStore.getState().show('chat', 'results')
    expect(useSidePanelStore.getState()).toMatchObject({ narrowOpen: true, open: { chat: false } })
    useSidePanelStore.getState().toggle('chat')
    expect(useSidePanelStore.getState().narrowOpen).toBe(false)
  })
})

describe('asking for the same thing twice', () => {
  it('counts, so the view acts again', async () => {
    const { useSidePanelStore } = await load()
    const s = useSidePanelStore.getState()
    s.showFile('code', 'c1', 'a.ts', 3)
    const one = useSidePanelStore.getState().fileFocus.c1!.seq
    s.showFile('code', 'c1', 'a.ts', 3)
    expect(useSidePanelStore.getState().fileFocus.c1!.seq).toBeGreaterThan(one)
  })
})

describe('the drag', () => {
  it('stays between readable and leaving the conversation readable', async () => {
    const { clampPanelWidth, PANEL_MIN_WIDTH, PANEL_DEFAULT_WIDTH } = await load()
    expect(clampPanelWidth(500, 1200)).toBe(500)
    expect(clampPanelWidth(10, 1200)).toBe(PANEL_MIN_WIDTH)
    expect(clampPanelWidth(5000, 1500)).toBe(1000)
    // 1000 px to share: the conversation keeps its 380.
    expect(clampPanelWidth(5000, 1000)).toBe(620)
    expect(clampPanelWidth(500, 300)).toBe(PANEL_MIN_WIDTH)
    expect(clampPanelWidth(Number.NaN, 1200)).toBe(PANEL_DEFAULT_WIDTH)
  })
})
