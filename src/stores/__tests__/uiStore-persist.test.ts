/**
 * uiStore persist (2.6.6 C3 / R1).
 *
 * This store was NOT persisted before. It carries currentView and
 * cloudGateOpen, so a naive persist would change what the app does on start:
 * it would reopen on whatever tab was left behind, or come up with the cloud
 * gate on screen. partialize therefore has to hold EXACTLY the fields that
 * are a stated preference, and this test is the guard on that word "exactly".
 *
 * Widened twice for 2.6.8. The web-parity round put sidebarOpen into the
 * written set: it is the user saying "rail" or "list", the same class of
 * choice as explorerCollapsed, and forgetting it on every restart is the bug
 * The owner reported. The design round added the agent panel's two geometry
 * fields and sidebarWidth, the dragged width of the left chat column (D1).
 * 4.0.0: the explorer and agent fields left with their columns; the right
 * panel has a store of its own (sidePanelStore.test.ts). Two fields remain. currentView / cloudGateOpen / cloudTeaser stay
 * forbidden, because those steer where the app STARTS rather than how it
 * looks.
 *
 * Run: npx vitest run src/stores/__tests__/uiStore-persist.test.ts
 */
import { describe, it, expect, vi } from 'vitest'

// The suite runs in node, where there is no localStorage. Without one, zustand
// skips the persist middleware entirely and there would be nothing to assert
// against. Hoisted so it exists before the store module is imported.
const memory = vi.hoisted(() => {
  const map = new Map<string, string>()
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size
    },
  }
  // zustand reaches for window.localStorage specifically, so the shim has to
  // sit there and not only on globalThis.
  const g = globalThis as unknown as { window?: { localStorage: typeof storage }; localStorage?: typeof storage }
  g.localStorage = storage
  g.window = { ...(g.window ?? {}), localStorage: storage }
  return storage
})

import { useUIStore } from '../uiStore'

describe('what the ui store writes to disk', () => {
  it('persists exactly the two preference fields of the chat list', () => {
    // Die Liste bleibt ausgeschrieben und wird nicht aus dem Zustand
    // abgeleitet, sie ist eine ERLAUBNIS und keine Beschreibung. Jedes weitere
    // Feld hier muss jemand hinschreiben und dabei begruenden, warum es einen
    // Neustart ueberleben soll; das ist der ganze Zweck dieser Zeile.
    //
    // Was ausdruecklich NICHT dazugehoert: die Aufgaben selbst. Die liegen in
    // agentTaskStore und werden gar nicht persistiert, weil eine
    // wiederhergestellte Zeile mit "laeuft" ueber den Zustand der Maschine
    // luegen wuerde, samt einem Abbrechen-Knopf, der nichts mehr abbricht.
    //
    // `sidebarWidth`: die gezogene Breite der Chatspalte links (D1, der Inhaber:
    // "bzw dynamisch mit vergroesserung anpassend"). Sie gehoert in dieselbe
    // Klasse wie die Geometrie der anderen Flaechen, eine VORLIEBE, die
    // niemand nach jedem Start neu einstellen will.
    //
    // `sidebarOpen` steht seit der Web-Paritaetsrunde ebenfalls hier und nicht
    // mehr im Gegentest unten: OB die Spalte offen ist, ist "Schiene" oder
    // "Liste" und damit dieselbe Klasse Vorliebe. Das
    // Vergessen bei jedem Start war der Fehler, den der Inhaber gemeldet hat.
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const written = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(Object.keys(written).sort()).toEqual([
      'sidebarOpen', 'sidebarWidth',
    ])
  })

  it('counter-test: nothing that steers the app start comes along', () => {
    const partialize = useUIStore.persist.getOptions().partialize!
    const written = partialize(useUIStore.getState()) as Record<string, unknown>
    // sidebarOpen left this list in the web-parity round, see the file header.
    for (const forbidden of ['currentView', 'cloudGateOpen', 'cloudTeaser', 'settingsFocus']) {
      expect(written).not.toHaveProperty(forbidden)
    }
    // Actions must not ride along either, they would be dead weight in storage.
    expect(Object.values(written).every((v) => typeof v !== 'function')).toBe(true)
  })

  it('keeps writing only those two after the state moved', () => {
    useUIStore.setState({
      currentView: 'settings', cloudGateOpen: true,
      sidebarWidth: 310, sidebarOpen: true,
    })
    const written = useUIStore.persist.getOptions().partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(written).toEqual({
      sidebarWidth: 310, sidebarOpen: true,
    })
  })

  it('and that is what actually lands in storage', () => {
    useUIStore.setState({ currentView: 'benchmark', cloudGateOpen: true, sidebarOpen: false })
    useUIStore.getState().setSidebarWidth(310, 1600)
    const raw = memory.getItem('locally-uncensored-ui')
    expect(raw).toBeTruthy()
    const parsed = JSON.parse(raw!)
    expect(parsed.state).toEqual({
      sidebarWidth: 310, sidebarOpen: false,
    })
  })
})
