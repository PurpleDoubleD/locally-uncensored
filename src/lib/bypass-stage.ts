/**
 * Bypass heisst: nie fragen (David, 13.12.2026: „Ja, Bypass = nie fragen“).
 *
 * Neben den Freigabekarten der Werkzeuge gibt es zwei Karten, die nicht an
 * einer Berechtigungsstufe haengen: die Nachfrage vor einer Webadresse, die
 * weder der Nutzer noch ein Webergebnis gebracht hat (lib/web-url-provenance,
 * „Ask before unknown web addresses“), und die vor einer heiklen Aktion im
 * LU-Browser (Formular absenden, Login, Zustimmen; lib/browser-tools). Unter
 * Bypass kommen beide nicht mehr.
 *
 * Was bleibt: die geheimen Orte sind in jeder Stufe zu (lib/agent-reach.ts),
 * und Bypass gilt nur fuer Zuege am PC. Ein Zug vom gekoppelten Handy und ein
 * Waechter haben ihre eigenen Grenzen (lib/remote-turn-caps.ts), ein Telefon
 * selbst kennt kein Bypass.
 */
import type { AgentRunContext } from '../api/agent-context'
import { isMobile } from './device-kind'
import { isPhoneTurn } from './remote-turn-caps'

/** Laeuft dieser Zug unter Bypass, am PC? */
export async function bypassFor(run: AgentRunContext | null | undefined): Promise<boolean> {
  if (!run || isMobile()) return false
  if (isPhoneTurn(run.conversationId)) return false
  // Code-Tab: das Preset des Laufs. Agent-Chat: der eine Schalter Ask/Bypass.
  if (run.mode) return run.mode === 'bypass'
  const { usePermissionStore } = await import('../stores/permissionStore')
  return usePermissionStore.getState().agentBypass === true
}
