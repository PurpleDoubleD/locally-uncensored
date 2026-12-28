/**
 * The right panel's state (4.0.0): what is kept, what the old columns hand
 * over, what belongs to one chat, and the limits of the drags.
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
  it('takes the dragged width of the Explorer, and keeps it', async () => {
    memory.setItem('locally-uncensored-ui', JSON.stringify({ version: 1, state: { sidebarOpen: true, explorerWidth: 410, explorerCollapsed: true } }))
    const first = await load()
    expect(first.useSidePanelStore.getState()).toMatchObject({ width: 410, openIn: [] })
    // The UI store forgets the old fields with its next write; the panel must
    // have them on disk by then.
    first.useUIStore.getState().toggleSidebar()
    expect(JSON.parse(memory.getItem('locally-uncensored-ui')!).state).not.toHaveProperty('explorerWidth')
    const second = await load()
    expect(second.useSidePanelStore.getState()).toMatchObject({ width: 410 })
  })

  it('the old default width was no wish', async () => {
    memory.setItem('locally-uncensored-ui', JSON.stringify({ version: 1, state: { explorerWidth: 280, explorerCollapsed: false } }))
    const { useSidePanelStore, PANEL_DEFAULT_WIDTH } = await load()
    expect(useSidePanelStore.getState().width).toBe(PANEL_DEFAULT_WIDTH)
  })

  it('a fresh installation: open nowhere, the plan in one line', async () => {
    const { useSidePanelStore } = await load()
    expect(useSidePanelStore.getState()).toMatchObject({ openIn: [], folded: ['plan'], sheetWidth: null, terminalUp: false })
  })
})

describe('what is written down', () => {
  it('exactly the sizes, where it is open and the folded parts, never what a sheet points at', async () => {
    const { useSidePanelStore } = await load()
    useSidePanelStore.getState().showFile('c1', 'src/a.ts', 12)
    useSidePanelStore.getState().showPreview('c2', { kind: 'server', url: 'http://localhost:5173/' })
    useSidePanelStore.getState().setTerminalUp(true)
    useSidePanelStore.getState().toggleSection('results')
    expect(Object.keys(stored()).sort()).toEqual(['folded', 'openIn', 'sheetWidth', 'terminalHeight', 'width'])
    expect(stored()).toMatchObject({ openIn: ['c1', 'c2'], folded: ['plan', 'results'] })
  })

  it('reads every field on its own, and drops what this build does not know', async () => {
    memory.setItem('lu-side-panel', JSON.stringify({ version: 1, state: { width: 400, sheetWidth: 'wide', folded: ['gone', 'files'], openIn: ['c1', 7, ''] } }))
    const { useSidePanelStore, TERMINAL_DEFAULT_HEIGHT } = await load()
    expect(useSidePanelStore.getState()).toMatchObject({ width: 400, sheetWidth: null, terminalHeight: TERMINAL_DEFAULT_HEIGHT, folded: ['files'], openIn: ['c1'] })
  })

  it('a narrow window opens and closes without touching the wide choice', async () => {
    const { useSidePanelStore, useUIStore } = await load()
    useUIStore.setState({ viewportWidth: 400 })
    useSidePanelStore.getState().show('c1', 'results')
    expect(useSidePanelStore.getState()).toMatchObject({ narrowOpen: 'c1', openIn: [] })
    useSidePanelStore.getState().toggle('c1')
    expect(useSidePanelStore.getState().narrowOpen).toBeNull()
  })
})

describe('what belongs to one chat', () => {
  it('is open in the chat it was opened in, and a new one starts without it', async () => {
    const { useSidePanelStore } = await load()
    const s = useSidePanelStore.getState()
    s.setOpen('c1', true)
    expect(useSidePanelStore.getState().openIn).toEqual(['c1'])
    // Opened before the first message it goes along with the chat, once.
    s.setOpen(null, true)
    s.adopt('c2')
    expect(useSidePanelStore.getState().openIn).toEqual(['c1', 'c2'])
    s.adopt('c3')
    expect(useSidePanelStore.getState().openIn).toEqual(['c1', 'c2'])
    s.setOpen('c1', false)
    expect((await load()).useSidePanelStore.getState().openIn).toEqual(['c2'])
  })

  it('remembers the last two hundred and not every chat there ever was', async () => {
    const { useSidePanelStore } = await load()
    for (let i = 0; i < 230; i++) useSidePanelStore.getState().setOpen(`c${i}`, true)
    expect(useSidePanelStore.getState().openIn).toHaveLength(200)
    expect(useSidePanelStore.getState().openIn.at(-1)).toBe('c229')
  })

  it('its key does nothing where there is nothing to show', async () => {
    const { useSidePanelStore } = await load()
    useSidePanelStore.setState({ mounted: { surface: 'chat', files: false, filled: false } })
    useSidePanelStore.getState().toggle('c1')
    expect(useSidePanelStore.getState().openIn).toEqual([])
  })

  it('never lies over a question of the chat in a narrow window', async () => {
    const { useSidePanelStore, useUIStore } = await load()
    useUIStore.setState({ viewportWidth: 400 })
    useSidePanelStore.setState({ mounted: { surface: 'code', files: true, filled: true, asked: true } })
    useSidePanelStore.getState().showFile('c1', 'a.ts')
    useSidePanelStore.getState().toggle('c1')
    expect(useSidePanelStore.getState().narrowOpen).toBeNull()
  })

  it('a sheet opens in its chat only, and back does not forget the file', async () => {
    const { useSidePanelStore } = await load()
    const s = useSidePanelStore.getState()
    s.showFile('c1', 'a.ts', 3)
    expect(useSidePanelStore.getState().view).toEqual({ c1: 'file' })
    s.back('c1')
    expect(useSidePanelStore.getState()).toMatchObject({ view: { c1: 'overview' }, file: { c1: { path: 'a.ts', line: 3 } } })
  })

  it('asking for the same line twice counts, so the view acts again', async () => {
    const { useSidePanelStore } = await load()
    const s = useSidePanelStore.getState()
    s.showFile('c1', 'a.ts', 3)
    const one = useSidePanelStore.getState().file.c1!.seq
    s.showFile('c1', 'a.ts', 3)
    expect(useSidePanelStore.getState().file.c1!.seq).toBeGreaterThan(one)
  })

  it('what was open before the first message goes along with the new chat', async () => {
    const { useSidePanelStore } = await load()
    const s = useSidePanelStore.getState()
    s.showFile(null, 'README.md')
    s.setPreview(null, { kind: 'server', url: 'http://localhost:5173/' })
    s.adopt('c1')
    const now = useSidePanelStore.getState()
    expect(now.view).toEqual({ c1: 'file', '': undefined })
    expect(now.file.c1?.path).toBe('README.md')
    expect(now.preview.c1).toEqual({ kind: 'server', url: 'http://localhost:5173/' })
    // The next new chat starts clean.
    s.adopt('c2')
    expect(useSidePanelStore.getState().view.c2).toBeUndefined()
  })
})

describe('the drags', () => {
  it('the panel stays between readable and leaving the conversation readable', async () => {
    const { clampPanelWidth, PANEL_MIN_WIDTH, PANEL_DEFAULT_WIDTH } = await load()
    expect(clampPanelWidth(500, 1200)).toBe(500)
    expect(clampPanelWidth(10, 1200)).toBe(PANEL_MIN_WIDTH)
    expect(clampPanelWidth(5000, 1500)).toBe(1000)
    // 1000 px to share: the conversation keeps its 380.
    expect(clampPanelWidth(5000, 1000)).toBe(620)
    expect(clampPanelWidth(500, 300)).toBe(PANEL_MIN_WIDTH)
    expect(clampPanelWidth(Number.NaN, 1200)).toBe(PANEL_DEFAULT_WIDTH)
  })

  it('covers the conversation exactly where both would not fit beside each other', async () => {
    const { panelCovers, PANEL_COVERS_BELOW, PANEL_MIN_WIDTH } = await load()
    // The folded chat list and three gaps around the panes, scaled by 1.15.
    const both = Math.ceil((380 + PANEL_MIN_WIDTH + 65 + 4 * 8) * 1.15)
    expect(Math.abs(PANEL_COVERS_BELOW - both)).toBeLessThan(5)
    expect([PANEL_COVERS_BELOW - 1, PANEL_COVERS_BELOW, Number.NaN].map(panelCovers)).toEqual([true, false, false])
  })

  it('a sheet takes a little under half until it is dragged, and is never narrower than the list', async () => {
    const { sheetWidthFor } = await load()
    expect(sheetWidthFor(null, 340, 1200)).toBe(552)
    expect(sheetWidthFor(null, 340, 900)).toBe(480)
    expect(sheetWidthFor(null, 340, 2400)).toBe(760)
    expect(sheetWidthFor(700, 340, 1200)).toBe(700)
    expect(sheetWidthFor(300, 420, 1200)).toBe(420)
    // The conversation keeps its room here too.
    expect(sheetWidthFor(null, 340, 800)).toBe(420)
  })

  it('the terminal leaves a third of the panel to what is above it', async () => {
    const { clampTerminalHeight, TERMINAL_DEFAULT_HEIGHT } = await load()
    expect(clampTerminalHeight(300, 780)).toBe(300)
    expect(clampTerminalHeight(5000, 780)).toBe(520)
    expect(clampTerminalHeight(1, 780)).toBe(120)
    expect(clampTerminalHeight(Number.NaN, 780)).toBe(TERMINAL_DEFAULT_HEIGHT)
  })
})
