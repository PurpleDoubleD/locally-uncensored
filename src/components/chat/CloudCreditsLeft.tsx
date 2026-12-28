import { useComposerCredits } from '../../hooks/useComposerCredits'
import { signalCreditsExhausted } from '../../lib/credits-exhausted'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { useUIStore } from '../../stores/uiStore'
import { TOOLBAR_LABEL_TEXT } from './AgentModeToggle'

/**
 * The LU Cloud credits left, in the bottom row of the prompt window, right
 * after the "Cloud" mark (3.1.7). Chat, Agent and Code share that row
 * (ChatInput), so all three show the same element, a new empty chat too.
 *
 * Quiet: a bare figure in the toolbar's small type, tabular, no frame, no
 * fill, so it reads as one more value of the row and not as a badge. Red
 * (the one warning tone, lib/hinweis) when it runs short; "Out of credits"
 * in words when nothing is left. Renders `null` for a local model, an own
 * provider and a signed out app, so it takes no place there and the row
 * stays exactly as it was. Nothing is added above the prompt field
 * (flash-hinweis-verschiebt-nichts.test.ts).
 *
 * The click goes where the tray's "Plan & Credits…" goes (Settings, General,
 * the account panel); with nothing left it opens the out-of-credits dialog,
 * whose button leads to plans and packs on lu-labs.ai.
 */
export function CloudCreditsLeft() {
  const credits = useComposerCredits()
  if (!credits) return null
  const red = credits.tone !== 'normal'
  return (
    <button
      type="button"
      data-testid="composer-credits-left"
      data-tone={credits.tone}
      title={credits.line}
      aria-label={credits.line}
      onClick={() => {
        if (credits.tone === 'empty') signalCreditsExhausted('credits')
        else useUIStore.getState().openSettingsAt({ page: 'account' })
      }}
      // Tabular figures for the number; the empty sentence is words, in the row's own type.
      className={`shrink-0 whitespace-nowrap ${TOOLBAR_LABEL_TEXT} ${credits.tone === 'empty' ? '' : 'lu-hud-num '}${red ? HINWEIS_TEXT.fehler : HINWEIS_TEXT.ruhig} hover:opacity-80 transition-opacity`}
    >
      {credits.short}
    </button>
  )
}
