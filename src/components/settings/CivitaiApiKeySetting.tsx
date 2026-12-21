/**
 * The CivitAI API key field.
 *
 * Discord #bug-reports 2026-08-28: "the field for the CivitAI
 * API key is gone from the UI". He was right, and he had already checked
 * Settings, Providers/Discover and the workflow finder before writing. The store
 * held `civitaiApiKey`, `setCivitaiApiKey` existed, the changelog mentioned the
 * key. And no component in the app ever called the setter, so there was no way
 * to put a key in. Search read the value (empty), downloads read it (empty),
 * and CivitAI answered with a bare 400 nobody could act on.
 *
 * Masked on purpose: this is a credential, and a settings page is a screen
 * people share in support threads. The value itself goes into the OS vault
 * where there is one (workflowStore.hydrateCivitaiApiKey), the same place the
 * provider keys and the HuggingFace token live.
 */
import { useEffect, useState } from 'react'
import { Check, AlertTriangle } from 'lucide-react'
import { looksLikeAFolderPath, CIVITAI_KEY_PLACEHOLDER, CIVITAI_KEY_LOOKS_WRONG } from '../../lib/civitai-key-shape'
import { HINWEIS_TEXT, HINWEIS_ZEILE } from '../../lib/hinweis'
import { useWorkflowStore } from '../../stores/workflowStore'
import { openExternal } from '../../api/backend'

/** Where CivitAI issues the key. Account page, API Keys section. */
export const CIVITAI_KEY_PAGE = 'https://civitai.com/user/account'

export function CivitaiApiKeySetting() {
  const apiKey = useWorkflowStore((s) => s.civitaiApiKey)
  const setApiKey = useWorkflowStore((s) => s.setCivitaiApiKey)
  const [draft, setDraft] = useState(apiKey)
  const [saved, setSaved] = useState(false)
  useEffect(() => { setDraft(apiKey) }, [apiKey])

  const looksWrong = looksLikeAFolderPath(draft)

  function save() {
    const next = draft.trim()
    // A14 second review: a value that is plainly a folder is NOT written.
    // Saying so under the field and storing it anyway was the worst of both:
    // the path went into the OS credential store, every CivitAI download kept
    // failing with a bare 400, and the field then showed a row of dots that
    // looked exactly like a key that was there. The line below says what is
    // wrong; refusing the write is what keeps it fixable.
    if (looksLikeAFolderPath(next)) return
    setApiKey(next)
    setDraft(next)
    setSaved(true)
  }

  return (
    <div className="space-y-2 py-1">
      <div className="t-micro text-gray-500 leading-relaxed">
        Used for the CivitAI search on the Models page and for the downloads it starts. Most CivitAI
        downloads are refused without a key, which is the HTTP 400 or 401 you see on a download that
        never begins. Create one on your CivitAI account page under API Keys. It goes into your
        system credential store where the OS has one, stays on this machine, and is sent to CivitAI
        only.
      </div>
      <div className="flex items-center gap-2">
        <input
          type="password"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); setSaved(false) }}
          onBlur={save}
          placeholder={CIVITAI_KEY_PLACEHOLDER}
          spellCheck={false}
          autoComplete="off"
          aria-label="CivitAI API key"
          className="set-field flex-1 min-w-0 font-mono"
        />
        <button
          onClick={save}
          className="set-btn"
        >
          {saved && <Check size={11} />}
          {saved ? 'Saved' : 'Save'}
        </button>
        {apiKey && (
          <button
            onClick={() => { setDraft(''); setApiKey(''); setSaved(false) }}
            className="px-2.5 py-1 rounded-md t-micro text-gray-500 hover:text-red-400 transition-colors"
          >
            Remove
          </button>
        )}
      </div>
      {/* Rot, nicht mehr Gelb: der Wert wird NICHT gespeichert, es muss also
          jemand handeln. Die Klassen kommen aus lib/hinweis.ts statt von Hand,
          die eigene Form nur wegen des `data-testid`, an dem die Tests haengen. */}
      {looksWrong && (
        <div
          data-testid="civitai-key-looks-wrong"
          role="alert"
          className={`${HINWEIS_ZEILE} ${HINWEIS_TEXT.fehler}`}
        >
          <AlertTriangle size={11} className="shrink-0 mt-0.5" />
          <span>{CIVITAI_KEY_LOOKS_WRONG}</span>
        </div>
      )}
      <button
        onClick={() => { void openExternal(CIVITAI_KEY_PAGE) }}
        className="t-micro text-gray-600 dark:text-gray-400 underline hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
      >
        Get a CivitAI API key
      </button>
    </div>
  )
}
