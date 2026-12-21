// LU Cloud account panel (Settings, at the foot of the rail). Signed out: inline
// email+password sign-in/sign-up. Signed in: email, tier, credits/token
// meters, manage-subscription (system browser), sign out. Enabling the cloud
// axis everywhere else (Create backend toggle, lu-cloud chat provider) hangs
// off the cloudAuthStore this panel drives via useCloudAuth.

import { useRef, useState } from 'react'
import { Loader2, LogOut, ExternalLink, User } from 'lucide-react'
import { signOutAccount, useCloudAuth } from '../../hooks/useCloudAuth'
import { useCloudAuthStore } from '../../stores/cloudAuthStore'
import { loginWithProvider } from '../../api/cloud/supabase'
import { cloudLink } from '../../lib/cloud-links'
import { MONOGRAM } from '../layout/brand'
import { openExternal } from '../../api/backend'
import { formatCount } from '../../lib/formatters'
import { creditsLeft, creditsLeftLine } from '../../lib/credits-left'
import { countUnsyncedAccountMemories } from '../../lib/memory-unsynced'
import { PAST_DUE_ACTION, PAST_DUE_BADGE, PAST_DUE_WALLET_LINE, PLAN_NAMES, pastDueLine } from '../../lib/past-due'
import { Modal } from '../ui/Modal'
import { ModalActions, ModalButton } from '../ui/ModalActions'
import { Hinweis } from '../ui/Hinweis'
import { useSettingsStore } from '../../stores/settingsStore'
import { useT } from '../../i18n'

/**
 * Run a sign-out and report what happened, in that order.
 *
 * `signOutAccount` throws when the saved session survived the delete — and it
 * deliberately leaves the store SIGNED IN, because the account really is still
 * usable on this machine. That is the safe half. The visible half was missing:
 * the throw was dropped by `void logout()`, so the panel simply kept showing
 * the account and the click looked like it had done nothing. The user walks
 * away from a shared machine believing they are signed out.
 *
 * Exported so the contract can be asserted without a DOM — the panel itself is
 * a React tree and the suite runs in the `node` environment.
 */
export async function runSignOut(
  logout: () => Promise<void>,
  report: (message: string | null) => void,
): Promise<void> {
  report(null)
  try {
    await logout()
  } catch (err) {
    report(err instanceof Error ? err.message : String(err))
  }
}

function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between t-micro">
        <span className="text-gray-600 dark:text-gray-400">{label}</span>
        <span className="text-gray-500 dark:text-gray-500 tabular-nums">
          {formatCount(used)} / {formatCount(limit)}
        </span>
      </div>
      <div className="h-1 rounded-full bg-gray-200 dark:bg-white/10 overflow-hidden">
        <div className="h-full rounded-full bg-gray-700 dark:bg-white/60" style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

// Same identities as lu-labs.ai/login — email+password inline, Google/GitHub
// via the system browser (PKCE loopback in loginWithProvider). The browser
// round-trip can hang on a closed tab, so a Cancel affordance aborts the wait
// and recovers the buttons instead of spinning out the full timeout.
function OAuthButtons({ onError }: { onError: (msg: string | null) => void }) {
  const { refresh } = useCloudAuth()
  const [waiting, setWaiting] = useState<'google' | 'github' | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const start = async (provider: 'google' | 'github') => {
    if (waiting) return
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setWaiting(provider)
    onError(null)
    try {
      await loginWithProvider(provider, ctrl.signal)
      await refresh()
    } catch (err) {
      if (!ctrl.signal.aborted) onError(err instanceof Error ? err.message : String(err))
    } finally {
      abortRef.current = null
      setWaiting(null)
    }
  }

  const btn =
    'flex-1 flex items-center justify-center gap-1.5 px-2 py-1.5 rounded t-body font-medium border border-gray-200 dark:border-white/10 bg-gray-100 dark:bg-white/5 text-gray-800 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-white/10 transition-colors disabled:opacity-40'

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <button type="button" disabled={waiting !== null} onClick={() => void start('google')} className={btn}>
          {waiting === 'google' ? (
            <Loader2 size={11} className="animate-spin" />
          ) : (
            <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden>
              <path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.1h6.5c-.1 1.1-.8 2.7-2.4 3.8l3.7 2.9c2.3-2.1 3.7-5.2 3.7-8.6z" />
              <path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-2.9l-3.8-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-6-2.1-6.9-5.1H1.2v3C3.2 21.3 7.3 24 12 24z" />
              <path fill="#FBBC05" d="M5.1 14.3c-.2-.7-.4-1.5-.4-2.3s.1-1.6.4-2.3v-3H1.2C.4 8.3 0 10.1 0 12s.4 3.7 1.2 5.3l3.9-3z" />
              <path fill="#EA4335" d="M12 4.7c1.8 0 3 .8 3.7 1.4L19 3C17 1.1 14.7 0 12 0 7.3 0 3.2 2.7 1.2 6.7l3.9 3C6 6.8 8.8 4.7 12 4.7z" />
            </svg>
          )}
          Google
        </button>
        <button type="button" disabled={waiting !== null} onClick={() => void start('github')} className={btn}>
          {waiting === 'github' ? (
            <Loader2 size={11} className="animate-spin" />
          ) : (
            <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.42 7.42 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
            </svg>
          )}
          GitHub
        </button>
      </div>
      {waiting !== null && (
        <button
          type="button"
          onClick={() => abortRef.current?.abort()}
          className="t-micro text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
        >
          Waiting for the browser… Cancel
        </button>
      )}
    </div>
  )
}

/** Signing out from the settings: the question about memories that were never
 *  synced, and what went wrong. Shared by the account page and the strip at
 *  the foot of the settings rail. */
function useSignOut(logout: () => Promise<void>) {
  const [signOutError, setSignOutError] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  /**
   * Wie viele Kontoerinnerungen noch nicht in der Wolke stehen, waehrend die
   * Nachfrage offen ist. `null` heisst: keine Nachfrage.
   *
   * R3-19, Entscheid vom 12.09.2026. Das Abmelden raeumt die
   * Kontosammlung aus der Ansicht. Wer nie synchronisiert hat, sieht seine
   * Eintraege auf dem naechsten Geraet nicht wieder, und das kam ohne
   * Nachfrage als Verlust an. Bei null offenen Eintraegen wird nicht gefragt:
   * eine Nachfrage, die immer kommt, wird weggeklickt wie ein Banner.
   */
  const [offeneErinnerungen, setOffeneErinnerungen] = useState<number | null>(null)

  const abmelden = async () => {
    setOffeneErinnerungen(null)
    setSigningOut(true)
    try {
      await runSignOut(logout, setSignOutError)
    } finally {
      setSigningOut(false)
    }
  }

  const onSignOut = async () => {
    if (signingOut || offeneErinnerungen !== null) return
    const offen = await countUnsyncedAccountMemories()
    if (offen > 0) {
      setOffeneErinnerungen(offen)
      return
    }
    await abmelden()
  }

  const dialog = (
    <Modal
      open={offeneErinnerungen !== null}
      onClose={() => setOffeneErinnerungen(null)}
      title={`${offeneErinnerungen ?? 0} memories are not synced yet. Sign out anyway?`}
      maxWidth="max-w-md"
    >
      <ModalActions className="mt-0">
        <ModalButton variant="quiet" onClick={() => setOffeneErinnerungen(null)}>
          Cancel
        </ModalButton>
        <ModalButton variant="primary" onClick={() => void abmelden()}>
          Sign out
        </ModalButton>
      </ModalActions>
    </Modal>
  )

  return { signOutError, signingOut, onSignOut, dialog }
}

/**
 * The account at the foot of the settings rail: always in sight, on every
 * page. The name opens the account page, where the meters and the sign in are.
 * `onOpen` is that navigation, so this file does not know the settings.
 */
export function AccountStrip({ onOpen, active }: { onOpen: () => void; active: boolean }) {
  // The store, not useCloudAuth(): AppShell already asks for the account, and
  // each mounted hook would start its own round of requests.
  const status = useCloudAuthStore((s) => s.status)
  const user = useCloudAuthStore((s) => s.user)
  const licenseActive = useCloudAuthStore((s) => s.licenseActive)
  const quota = useCloudAuthStore((s) => s.quota)
  const pastDue = useCloudAuthStore((s) => s.pastDue)
  const avatar = useSettingsStore((s) => s.settings.userAvatarDataUrl)
  const signOut = useSignOut(signOutAccount)
  const tr = useT()
  const signedIn = status === 'signed-in' && !!user
  const name = signedIn ? (user.email ?? user.id) : status === 'probing' ? tr('settings.account.checking') : tr('settings.account.signedOut')
  const left = signedIn && licenseActive && quota ? creditsLeft(quota) : null
  const limit = quota?.limits.credits ?? 0
  const plan = licenseActive ? (PLAN_NAMES[quota?.tier ?? ''] ?? quota?.tier ?? '') : pastDue ? PAST_DUE_BADGE : tr('settings.account.noPlan')

  return (
    <div data-testid="account-strip">
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? 'page' : undefined}
        className={`w-full flex items-center gap-2.5 p-2 rounded-lg text-left transition-colors ${active ? 'bg-lu-accent-soft' : 'hover:bg-gray-100 dark:hover:bg-white/[0.05]'}`}
      >
        {avatar
          ? <img src={avatar} alt="" className="w-8 h-8 rounded-full object-cover shrink-0" />
          : <span aria-hidden className="w-8 h-8 rounded-full shrink-0 flex items-center justify-center t-control font-medium bg-gray-200 dark:bg-white/10 text-gray-700 dark:text-gray-200">{signedIn ? name.charAt(0).toUpperCase() : <User size={14} />}</span>}
        <span className="min-w-0 flex-1">
          <span className="block t-control text-gray-900 dark:text-gray-100 truncate" title={signedIn ? name : undefined}>{name}</span>
          <span className={`block t-micro truncate ${signedIn && pastDue && !licenseActive ? 'text-red-600 dark:text-red-400' : 'text-gray-500'}`}>
            {signedIn
              ? [plan, left ? creditsLeftLine(left, { short: true }) : ''].filter(Boolean).join(' · ')
              : status === 'probing' ? 'LU Cloud' : tr('settings.account.signIn')}
          </span>
        </span>
      </button>
      {left && limit > 0 && (
        <div className="mx-2 mt-1 h-1 rounded-full bg-gray-200 dark:bg-white/10 overflow-hidden" aria-hidden>
          <div className="h-full rounded-full bg-lu-accent-edge" style={{ width: `${Math.min(100, Math.round((Math.max(0, quota?.remaining.credits ?? 0) / limit) * 100))}%` }} />
        </div>
      )}
      {signedIn && (
        <div className="flex items-center gap-4 px-2 pt-1.5">
          <button type="button" className="t-micro text-gray-500 hover:text-gray-900 dark:hover:text-gray-100 transition-colors" onClick={() => void openExternal(cloudLink(licenseActive || pastDue ? '/account' : '/pricing', 'account'))}>
            {licenseActive || pastDue ? tr('settings.account.manage') : tr('settings.account.plans')}
          </button>
          <button type="button" disabled={signOut.signingOut} className="t-micro text-gray-500 hover:text-gray-900 dark:hover:text-gray-100 transition-colors disabled:opacity-40" onClick={() => void signOut.onSignOut()}>
            {tr('settings.account.signOut')}
          </button>
        </div>
      )}
      {signOut.signOutError && <p role="alert" className="px-2 pt-1 t-micro text-red-600 dark:text-red-400">{signOut.signOutError}</p>}
      {signOut.dialog}
    </div>
  )
}

/** The same account in the narrow window, where the rail has no room. */
export function AccountLine({ onOpen, active }: { onOpen: () => void; active: boolean }) {
  const user = useCloudAuthStore((s) => s.user)
  const quota = useCloudAuthStore((s) => s.quota)
  const licenseActive = useCloudAuthStore((s) => s.licenseActive)
  const tr = useT()
  return (
    <button type="button" data-testid="account-line" onClick={onOpen} aria-current={active ? 'page' : undefined} className="flex items-center gap-1.5 min-w-0 px-2 py-1 rounded-lg t-control text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-white/[0.05]">
      <User size={13} className="shrink-0" />
      <span className="truncate">{user ? (user.email ?? user.id) : tr('settings.account.signIn')}</span>
      {user && licenseActive && quota && <span className="shrink-0 text-gray-500">{creditsLeftLine(creditsLeft(quota), { short: true })}</span>}
    </button>
  )
}

export function AccountPanel() {
  const { status, login, signup, logout } = useCloudAuth()
  const user = useCloudAuthStore((s) => s.user)
  const licenseActive = useCloudAuthStore((s) => s.licenseActive)
  const quota = useCloudAuthStore((s) => s.quota)
  const pastDue = useCloudAuthStore((s) => s.pastDue)
  const pastDueTier = useCloudAuthStore((s) => s.pastDueTier)

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [mode, setMode] = useState<'signin' | 'signup'>('signin')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const signOut = useSignOut(logout)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy || !email || !password) return
    setBusy(true)
    setError(null)
    try {
      if (mode === 'signin') await login(email, password)
      else await signup(email, password)
      setPassword('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (status === 'probing') {
    return (
      <div className="flex items-center gap-2 py-1 t-body text-gray-500">
        <Loader2 size={11} className="animate-spin" /> Checking account…
      </div>
    )
  }

  if (status === 'signed-out' || !user) {
    return (
      <form onSubmit={submit} className="space-y-2">
        <p className="t-body text-gray-600 dark:text-gray-400">
          Sign in to render images, video and chat on LU's cloud GPUs. Local features never need an account.
        </p>
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="Email"
          aria-label="Email"
          autoComplete="email"
          className="set-field w-full"
        />
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Password"
          aria-label="Password"
          autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
          className="set-field w-full"
        />
        {error && <p className="t-micro text-red-500 dark:text-red-400">{error}</p>}
        <div className="flex items-center gap-2">
          <button
            type="submit"
            disabled={busy || !email || !password}
            className="lu-primary flex items-center gap-1.5 px-3 py-1.5 rounded t-body disabled:opacity-40 transition-colors"
          >
            {busy ? <Loader2 size={11} className="animate-spin" /> : (
              /* Monogram, not the stock cloud glyph. Der Knopf traegt jetzt in
                 BEIDEN Modi die Akzentflaeche mit dunklem Text (.lu-primary),
                 also muss das Monogramm auch in beiden Modi dunkel sein —
                 vorher kippte es mit dem Modus, weil der Knopf das tat. */
              <img
                src={MONOGRAM}
                alt=""
                width={12}
                height={12}
                draggable={false}
                className="shrink-0 select-none invert"
              />
            )}
            {mode === 'signin' ? 'Sign in' : 'Create account'}
          </button>
          <button
            type="button"
            onClick={() => { setMode(mode === 'signin' ? 'signup' : 'signin'); setError(null) }}
            className="t-micro text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
          >
            {mode === 'signin' ? 'No account yet? Sign up' : 'Have an account? Sign in'}
          </button>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex-1 h-px bg-gray-200 dark:bg-white/10" />
          <span className="t-micro text-gray-400 dark:text-gray-600">or continue with</span>
          <div className="flex-1 h-px bg-gray-200 dark:bg-white/10" />
        </div>
        <OAuthButtons onError={setError} />
      </form>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <div className="t-body text-gray-900 dark:text-gray-100">{user.email ?? user.id}</div>
          <div className="t-micro text-gray-500">
            {licenseActive ? `Plan: ${PLAN_NAMES[quota?.tier ?? ''] ?? quota?.tier ?? 'active'}` : pastDue ? PAST_DUE_BADGE : 'No active plan'}
          </div>
        </div>
        <button
          onClick={() => void signOut.onSignOut()}
          disabled={signOut.signingOut}
          className="flex items-center gap-1 px-2 py-1 rounded t-micro text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/5 transition-colors disabled:opacity-40"
        >
          {signOut.signingOut ? <Loader2 size={10} className="animate-spin" /> : <LogOut size={10} />} Sign out
        </button>
      </div>

      {signOut.dialog}

      {/* A sign-out that did not happen has to say so HERE. The account is
          still shown above (the store stays signed-in on purpose), so without
          this line the failure is invisible and the panel reads like a
          sign-out that simply took no effect. */}
      {signOut.signOutError && (
        <p role="alert" className="t-micro text-red-500 dark:text-red-400">
          {signOut.signOutError}
        </p>
      )}

      {/* A failed renewal, said in plain words with the way to settle it.
          Until 3.0.5 this account read "No active plan" and was offered a new
          one. Paying happens on lu-labs.ai, the app takes no payment. */}
      {pastDue && (
        <div className="space-y-1.5" data-testid="past-due-notice">
          <Hinweis ton="fehler">
            {pastDueLine(pastDueTier)}
            {licenseActive ? ` ${PAST_DUE_WALLET_LINE}` : ''}
          </Hinweis>
          <button
            onClick={() => void openExternal(cloudLink('/account', 'account'))}
            className="set-btn"
          >
            <ExternalLink size={10} /> {PAST_DUE_ACTION}
          </button>
        </div>
      )}

      {licenseActive && quota ? (
        <div className="space-y-2">
          {/* One shared compute-credit wallet, chat, images, video and voice
              all draw from the same budget. It refills on the subscription's
              renewal date, not on the 1st. */}
          <Meter
            label="Cloud credits (this billing period)"
            used={Number(quota.used.credits_used)}
            limit={quota.limits.credits}
          />
          {/* The tray's "credits left" (Plan & Credits… lands here), same sum. */}
          <p data-testid="credits-left" className="t-micro text-gray-500 dark:text-gray-500 tabular-nums">
            {creditsLeftLine(creditsLeft(quota))}
          </p>
        </div>
      ) : (
        !pastDue && (
          <p className="t-body text-gray-600 dark:text-gray-400">
            Pick a plan to unlock cloud rendering and chat.
          </p>
        )
      )}

      {/* Not next to the notice: the server refuses a new plan until the open
          invoice is settled, and its button already leads to the account. */}
      {!(pastDue && !licenseActive) && (
        <button
          onClick={() => void openExternal(cloudLink(licenseActive ? '/account' : '/pricing', 'account'))}
          className="flex items-center gap-1 t-micro text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 transition-colors"
        >
          <ExternalLink size={10} /> {licenseActive ? 'Manage subscription' : 'View plans'} on lu-labs.ai
        </button>
      )}
    </div>
  )
}
