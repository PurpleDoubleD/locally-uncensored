import { SkillsSettings } from './SkillsSettings'
import { CreditLimitSettings, RunTokenLimitSettings } from './CreditLimitSettings'
import { CommandRulesSettings } from './CommandRulesSettings'
import { createContext, useContext, useState, useEffect, useLayoutEffect, useRef, type ReactNode, type ChangeEvent } from 'react'
import { withDetail } from '../../lib/error-text'
import { ArrowLeft, RotateCcw, Sun, Moon, Check, X, Loader2, Shield, Lock, User, Download, AlertTriangle, Search } from 'lucide-react'
import { type SettingsTab } from '../../lib/settings-reset'
import { comfyCrashText } from '../../lib/comfy-crash'
import { onComfyEnded } from '../../lib/comfy-ended'
import { runSettingsReset } from '../../lib/run-settings-reset'
import { armedScopeFor, type ResetArm, type ResetArmScope } from '../../lib/reset-arming'
import {
  PAGE_LABEL_KEYS, SETTINGS_GROUPS, SETTINGS_PAGE_IDS, firstPageOf, groupOf, pagesOf, sectionAnchorId, sectionLabel, sectionsFor,
  type SettingsPageId, type SettingsSectionFlags,
} from './settings-nav'
import { searchSettings, type SettingsHit } from './settings-search'
import { MoreSettings, Segmented, SettingRow, SettingsSubhead } from './SettingRow'
import type { Settings } from '../../types/settings'
import { useT, t as translateNow, UI_LANGUAGES, UI_LANGUAGE_NAMES, uiLanguage } from '../../i18n'
import { AgentChangeLog } from './AgentChangeLog'
import { WatcherSettings } from './WatcherSettings'
import { ChatReplyTimeoutSettings } from './ChatReplyTimeoutSettings'
import { CompactThresholdInput } from './CompactThresholdInput'
import { HowItWorks } from '../ui/HowItWorks'
import { HOWTO, HANDBOOK_START, handbookUrl } from '../../lib/howto'
import { useSettingsStore } from '../../stores/settingsStore'
import { rerunOnboarding } from '../../lib/onboarding-rerun'
import { useUIStore } from '../../stores/uiStore'
import { SliderControl } from './SliderControl'
import { THINK_BUDGET_STEP, normalizeThinkBudget } from '../../lib/think-budget'
import { InlineToggle } from './InlineToggle'
import { AgentSandboxSetting } from './AgentSandboxSetting'
import { AgentApprovalSetting } from './AgentApprovalSetting'
import { ChatRecallToggle } from './ChatRecallToggle'
import { composerHint, enterKeyMode } from '../../lib/enter-key'
import { DictationSettings, ReadAloudSettings } from './SpeechSettings'
import { VoiceCallSettings } from './VoiceMicSettings'
import { LogFileSettings } from './LogFileSettings'
import { PersonaPanel } from '../personas/PersonaPanel'
import { AccountLine, AccountPanel, AccountStrip } from '../auth/AccountPanel'
import { downloadSuffix } from '../../lib/formatters'
// Der Satz zum Startfehler kommt fuer beide Oberflaechen aus dieser Stelle
// (Ticket 007). Statisch geladen, weil ihn der Beobachter unten in dem
// Augenblick braucht, in dem ein Start gescheitert ist: eine Meldung darf
// nicht erst darauf warten, dass ein Stueck Programm nachgeladen wird.
import { comfyStartupError, comfyCrashAdvice, comfyStartThrowText, comfyDeviceLine, COMFY_START_FAILED } from '../create/experimental/comfyError'
import { Modal } from '../ui/Modal'
import { ModalActions, ModalButton } from '../ui/ModalActions'

import { useAgentModeStore } from '../../stores/agentModeStore'
import { DEFAULT_SETTINGS, FEATURE_FLAGS } from '../../lib/constants'
import { MemorySettings } from './MemorySettings'
import { ChatBackupSettings } from './ChatBackupSettings'
import { ImportScanSkeleton } from '../layout/ViewSkeletons'
import { LocalApiSettings } from './LocalApiSettings'
import { RemoteAccessSettings } from './RemoteAccessSettings'
import { RemoteAccessDocs } from './RemoteAccessDocs'
import { HardwareSettings } from './HardwareSettings'
import { AppleHardwareInfo } from './AppleHardwareInfo'
import { DataFolderWhere, DataFolderAfterword } from './DataFolderWhere'
import { DownloadLimitSetting } from './DownloadLimitSetting'
import { RuntimeFolderSetting } from './RuntimeFolderSetting'
import { StorageFolderSetting } from './StorageFolderSetting'
import { ComfyFolderTargets } from './ComfyFolderTargets'
import { GalleryRestoreSkipSetting } from './GalleryRestoreSkipSetting'
import { ChatbotImporter } from '../import/ChatbotImporter'
import { ProviderSettings } from './ProviderConfig'
import { BuiltinEngineSettings } from './BuiltinEngineSettings'
import { IdleUnloadSetting, LoadAtStartSetting } from './IdleUnloadSetting'
import { MlxMediaSettings } from './MlxMediaSettings'
import { CustomNodesSettings } from './CustomNodesSettings'
import { useProviderStore } from '../../stores/providerStore'
import { useComfyInstallStore } from '../../stores/comfyInstallStore'
import { ComputerControlSettings, PermissionSettings } from './PermissionSettings'
import { MCPServerSettings } from './MCPServerSettings'
import { WorkflowList } from '../agents/WorkflowList'
import { WorkflowBuilder } from '../agents/WorkflowBuilder'
import { useUpdateStore, isNewerVersion } from '../../stores/updateStore'
import { useReleaseNotesStore } from '../../stores/releaseNotesStore'
import { releaseNoteFor } from '../../lib/release-notes'
import { timeAgo } from '../../lib/time-ago'
import { backendCall, isTauri, isMacOS, isWindows, openExternal } from '../../api/backend'
import { comfyPathPlaceholder } from '../../lib/comfy-path-placeholder'
import { troubleshootHinweis, type TroubleshootHinweis } from './troubleshoot-message'
import { isMlxImageHost } from '../../api/mlx-image'
import { ArrowUpCircle, KeyRound, RefreshCw } from 'lucide-react'
import { CLOUD_BASE } from '../../api/cloud/config'
import { cloudLink } from '../../lib/cloud-links'
import { formatBytes } from '../../lib/formatters'
import { syncCustomModelDir, type CustomModelDirResult } from '../../lib/custom-model-dir'
import { listBundledModels, lastCustomScanDir, lastScanDirs, type ScannedDir } from '../../api/engine'
import { lmStudioModelDir } from '../../api/model-folders'
import {
  luEngineFolderPlaceholder, lmStudioFolderNote, lmStudioFolderPath,
  macOsWillAskForFolder, MACOS_FOLDER_ACCESS_NOTE,
  type LmStudioModelDir,
} from '../../lib/model-storage-rows'
import { CivitaiApiKeySetting } from './CivitaiApiKeySetting'
import { HfTokenSetting } from './HfTokenSetting'
import { HINWEIS_TEXT, PUNKT_FARBE } from '../../lib/hinweis'
import { userAgentProblem } from '../../lib/search-user-agent'
import { SEARCH_PROVIDERS, normalizeSearchProvider } from '../../lib/search-providers'
import { ContentPolicySettings } from './ContentPolicySettings'
import { isLmStudioProvider } from '../../lib/hf-to-provider'
import { TEMPERATURE_MAX, TEMPERATURE_HELP, TEMPERATURE_HELP_LABEL } from '../../lib/sampling'
import { HighTemperatureWarning } from '../chat/HighTemperatureWarning'
import { BoundedNumberInput } from './BoundedNumberInput'
import { CONTEXT_WINDOW_MAX, MAX_TOKENS_MAX, SUB_AGENT_LIMIT_MAX, AGENT_LIMIT_MAX } from '../../lib/number-limits'
import { usePageMemoryStore } from '../../stores/pageMemoryStore'
import { SeparateComfyInstall, COMFY_PATH_CONNECT_HINT } from './SeparateComfyInstall'
import { GitInstallButton } from '../ui/GitInstallButton'
import { isGitMissing } from '../../lib/git-missing'

// ── User profile picture (Appearance) ───────────────────────────
// Self-contained like HfDownloadPathSetting. Stores the picture as a
// downscaled base64 data URL (≤256px PNG) in settings so persisted state
// stays small. Shows next to the user's messages in chat / code / agent.
// The AI avatar is always the LU monogram and is NOT user-settable.
function AvatarSetting() {
  const userAvatarDataUrl = useSettingsStore((s) => s.settings.userAvatarDataUrl)
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  const inputRef = useRef<HTMLInputElement>(null)

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // allow re-picking the same file
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const img = new Image()
      img.onload = () => {
        // Downscale to ≤256px (longest edge) so the persisted data URL is small.
        const MAX = 256
        const scale = Math.min(1, MAX / Math.max(img.width, img.height))
        const w = Math.max(1, Math.round(img.width * scale))
        const h = Math.max(1, Math.round(img.height * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.drawImage(img, 0, 0, w, h)
        updateSettings({ userAvatarDataUrl: canvas.toDataURL('image/png') })
      }
      img.src = reader.result as string
    }
    reader.readAsDataURL(file)
  }

  return (
    <SettingRow label="Profile picture" hint="Shown next to your messages. It stays on this computer.">
      {userAvatarDataUrl ? (
        <img src={userAvatarDataUrl} alt="" className="w-7 h-7 rounded-md object-cover" />
      ) : (
        <div className="w-7 h-7 rounded-md bg-gray-100 dark:bg-white/5 flex items-center justify-center">
          <User size={13} className="text-gray-700 dark:text-gray-300" />
        </div>
      )}
      <button type="button" onClick={() => inputRef.current?.click()} className="set-btn">
        {userAvatarDataUrl ? 'Change' : 'Upload'}
      </button>
      {userAvatarDataUrl && (
        <button type="button" onClick={() => updateSettings({ userAvatarDataUrl: '' })} className="set-btn">Remove</button>
      )}
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        onChange={onPick}
        className="hidden"
      />
    </SettingRow>
  )
}

// ── Pages and sections ──────────────────────────────────────────

/** The how-to line of a settings section. Renders nothing for a topic that
 *  has no film yet. */
function HowtoRow({ topic }: { topic: string }) {
  if (!HOWTO[topic]) return null
  return <div className="py-1"><HowItWorks topic={topic} variant="line" placement="above-start" /></div>
}

/** The page that shows, and whether it holds one section only: then the page
 *  title is its heading already and the section does not repeat it. */
const PageContext = createContext<{ current: SettingsPageId; single: boolean }>({ current: 'appearance', single: false })

function Page({ id, children }: { id: SettingsPageId; children: ReactNode }) {
  return useContext(PageContext).current === id ? <>{children}</> : null
}

/** A heading and its settings. Always open: a page is short enough to read
 *  (3.1.9), and the `id` is where a link and the search jump to. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  const tr = useT()
  const { single } = useContext(PageContext)
  return (
    <section id={sectionAnchorId(title)} aria-label={sectionLabel(title, tr)} className="scroll-mt-16 not-first:pt-7">
      {!single && <h2 className="t-title pb-1.5 text-gray-900 dark:text-gray-100">{sectionLabel(title, tr)}</h2>}
      {children}
    </section>
  )
}

// ── Workflow Section (inline, manages list/builder view) ────────

function WorkflowSection() {
  const [view, setWfView] = useState<'list' | 'builder'>('list')
  const [editingId, setEditingId] = useState<string | undefined>()

  if (view === 'builder') {
    return (
      <WorkflowBuilder
        workflowId={editingId}
        onSave={() => { setWfView('list'); setEditingId(undefined) }}
        onCancel={() => { setWfView('list'); setEditingId(undefined) }}
      />
    )
  }

  return (
    <WorkflowList
      onEdit={(id) => { setEditingId(id); setWfView('builder') }}
      onCreate={() => { setEditingId(undefined); setWfView('builder') }}
    />
  )
}

// ── Storage (the user's own model folder) ─────────────────
//
// GH #122 + Discord "Read me first": this folder was a
// download TARGET and nothing else. Models already sitting in it were never
// looked at, and the copy above the field said nothing about that, so the
// Models tab stayed empty beside a folder full of models. It is read now
// (lib/custom-model-dir.ts), and the copy says what it does.

export function HfDownloadPathSetting() {
  const override = useSettingsStore(s => s.settings.hfDownloadPathOverride)
  const [draft, setDraft] = useState(override)
  // Der Ordnerwaehler hat nicht aufgemacht: Stufe (c), der Klick sollte etwas
  // aendern und hat es nicht. Ein Abbruch im Dialog liefert null und ist kein
  // Fehler, hier landet also nur ein echter Fehlschlag.
  const [pickError, setPickError] = useState<string | null>(null)
  const [comfy, setComfy] = useState<CustomModelDirResult | null>(null)
  const [scan, setScan] = useState<ScannedDir | null>(null)
  // The folder LU reads while the field is empty. Row 0 of the listing is the
  // app's own models dir, which is exactly the folder the LU Engine loads
  // from, so the empty field can name it instead of saying "(auto-detect)"
  // and leaving the user to guess.
  const [autoDir, setAutoDir] = useState('')
  /** Typed but not stored yet. Null means there is nothing owed. Declared
   *  before the effect below because that effect asks it. */
  const pendingPath = useRef<string | null>(null)
  // The store value flows back into the box, EXCEPT while the user is in the
  // middle of typing one. A16 counter-check follow-up: with a half typed path
  // owed, a store write from anywhere would have pulled the box back to the
  // stored value under the cursor.
  //
  // Das lief bis 04.09.2026 in einem Effekt und damit NACH dem Zeichnen: der
  // Kasten zeigte eine Bildfolge lang noch den alten Wert und wurde dann
  // ueberschrieben, also zwei Durchlaeufe fuer eine Aenderung. Jetzt wird der
  // Wert waehrend des Renderns nachgezogen, was React fuer genau diesen Fall
  // vorsieht: der Durchlauf wird verworfen und sofort mit dem neuen Wert
  // wiederholt, bevor etwas auf dem Schirm landet.
  const [zuletztGespeichert, setZuletztGespeichert] = useState(override)
  if (zuletztGespeichert !== override) {
    setZuletztGespeichert(override)
    if (pendingPath.current === null) setDraft(override)
  }

  // How the GGUF scan itself fared in that folder. A folder too big to finish
  // within the budget returns a real but partial list, and the only person who
  // can do anything about that is the one who chose the folder.
  //
  // Runs with and without an override since 2.6.8: without one there is no
  // scan verdict to show, but the listing is still the only place the app dir
  // is known, and the placeholder needs it.
  useEffect(() => {
    let alive = true
    void listBundledModels()
      .then(() => {
        if (!alive) return
        setScan(override ? lastCustomScanDir() : null)
        setAutoDir(lastScanDirs()[0]?.path ?? '')
      })
      .catch(() => { if (alive) { setScan(null); setAutoDir('') } })
    return () => { alive = false }
  }, [override])

  // Both directions of the folder: our own GGUF scan reads it on the next
  // model refresh, and the ComfyUI-shaped subfolders in it are handed to
  // ComfyUI. Runs on mount too, so a folder set by an older build reaches
  // ComfyUI without the user having to touch the field again.
  useEffect(() => {
    let alive = true
    void syncCustomModelDir(override).then((res) => { if (alive) setComfy(res) })
    return () => { alive = false }
  }, [override])

  // One line, and only when there is something to say.
  const scanNote = modelDirScanNote(scan?.status)
  // A folder that cannot be read at all has one problem, not two, so the
  // ComfyUI handoff note steps aside for those two verdicts: it would say the
  // same thing in different words. `truncated` is a different matter. The
  // folder IS readable, the walk simply ran out of budget, and what LU hands
  // to ComfyUI is unaffected by that, so both lines belong on screen.
  const scanHidesHandoff =
    scan?.status === 'unreachable' || scan?.status === 'denied' || scan?.status === 'unusable'

  // A16 (A14-2a), Windows counter-check 02.09.: the folder was stored on Enter
  // or on blur and on nothing else. Type a path, walk away to another tab or
  // close Settings, and the value stood in the box while
  // `hfDownloadPathOverride` stayed empty and Installed never changed. The
  // counter-check's first attempt concluded from that the folder was being
  // ignored, which is the reading anyone would reach.
  //
  // The first answer to that was a 600 ms debounce, and the follow-up
  // counter-check showed what it cost. The debounce wrote the TRIMMED value
  // into the store while the field was still being typed in, the effect above
  // pushed the store value straight back into the box, and a path with a space
  // in it lost that space mid word: "C:\Program " became "C:\Program", the
  // cursor jumped to the end, and the next keystrokes produced
  // "C:\ProgramFiles". A half typed path also reached the folder scan, which
  // then hung a red "unreachable" line under a field nobody had finished
  // filling in.
  //
  // So no timer writes anything any more. The field commits on blur, on Enter
  // and when it goes away, and the third of those is what the finding was
  // actually about: walking away from a settings field IS a blur or an
  // unmount, so nothing is lost without a clock having to guess when the user
  // is done.

  /** Store it. Everything that saves goes through here, so clearing the debt
   *  cannot be forgotten on one path. */
  function commit(next: string) {
    pendingPath.current = null
    const store = useSettingsStore.getState()
    if (store.settings.hfDownloadPathOverride === next) return
    store.updateSettings({ hfDownloadPathOverride: next })
    // The Models tab is the surface this setting is about: refresh it now
    // instead of after the next navigation.
    window.dispatchEvent(new CustomEvent('lu-models-refresh'))
  }

  function apply(next: string) {
    setDraft(next)
    commit(next)
  }

  /** One keystroke. Stored verbatim, trailing space and all: it is trimmed at
   *  commit time and not before, so a path that is still being typed keeps the
   *  space the next word needs. */
  function typePath(next: string) {
    setDraft(next)
    pendingPath.current = next
  }

  // Closing Settings or switching tabs unmounts this field. Whatever was owed
  // at that moment is stored, not thrown away.
  useEffect(() => () => {
    const owed = pendingPath.current
    pendingPath.current = null
    if (owed === null) return
    const store = useSettingsStore.getState()
    const trimmed = owed.trim()
    if (store.settings.hfDownloadPathOverride === trimmed) return
    store.updateSettings({ hfDownloadPathOverride: trimmed })
    window.dispatchEvent(new CustomEvent('lu-models-refresh'))
  }, [])

  async function pickFolder() {
    setPickError(null)
    try {
      const chosen = await backendCall<string | null>('pick_folder')
      // Ueber `apply`, nicht am Feld vorbei: das ist der eine Weg, der die
      // offene Tippschuld loescht und die Modellliste anstoesst.
      if (chosen) apply(chosen)
    } catch (e) {
      setPickError(withDetail('The folder picker did not open. Type or paste the path into the field instead.', e))
    }
  }

  return (
    <div className="set-block space-y-2" data-testid="builtin-folder-setting">
      <p className="t-body text-gray-700 dark:text-gray-300">LU Engine folder</p>
      <div className="t-micro text-gray-500 leading-relaxed">
        LU downloads GGUFs here and reads every <code className="font-mono">.gguf</code> in a folder you set, up to four levels down. Models here run on the LU Engine. Leave it empty and LU uses its own folder, which it reads two levels down.
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => typePath(e.target.value)}
          onBlur={() => apply(draft.trim())}
          onKeyDown={(e) => { if (e.key === 'Enter') apply(draft.trim()) }}
          placeholder={luEngineFolderPlaceholder(autoDir)}
          aria-label="LU Engine folder"
          className="set-field flex-1 font-mono"
        />
        <button
          onClick={pickFolder}
          className="set-btn"
        >
          Browse…
        </button>
        {override && (
          <button
            onClick={() => apply('')}
            className="px-2.5 py-1 rounded-md t-micro text-gray-500 hover:text-red-400 transition-colors"
          >
            Reset
          </button>
        )}
      </div>
      {/* A14: setting a folder under Desktop, Documents or Downloads makes
          macOS ask for access the first time LU walks it. That is the system
          asking on the user's behalf and nothing here prevents it; the panel
          only stops it from arriving as a surprise from an app that just
          started reading a folder. Shown for the path the user typed as well
          as for one he picked, and only on the Mac. */}
      {macOsWillAskForFolder(draft || override, isMacOS()) && (
        <div data-testid="macos-folder-access-note" className="t-micro leading-relaxed text-gray-500">
          {MACOS_FOLDER_ACCESS_NOTE}
        </div>
      )}
      {/* Jeder der drei Scan-Saetze endet damit, dass der Nutzer den Pfad
          aendern muss, damit seine Modelle vollstaendig auftauchen. Das ist
          kein Nebenbei, also der Fehlerton (lib/hinweis.ts). */}
      {override && scanNote && (
        <div data-testid="model-dir-scan-note" className={`t-micro leading-relaxed ${HINWEIS_TEXT.fehler}`}>
          {scanNote}
        </div>
      )}
      {override && comfy !== null && !scanHidesHandoff && <CustomModelDirNote result={comfy} />}
      {pickError && (
        <p role="alert" className="t-micro text-red-500 dark:text-red-400 leading-snug whitespace-pre-line">
          {pickError}
        </p>
      )}
    </div>
  )
}

/**
 * What the folder scan found, in one sentence, or nothing at all.
 *
 * A13, Windows counter-check 2026-09-02: `C:\` as the model folder stayed
 * fully operable and said nothing. Rust had the answer the whole time (the
 * walk has a five second deadline and a 20 000 entry budget per folder and
 * reports `truncated` when it runs out), the panel simply never showed it, and
 * a partial list that looks complete is the kind of thing people debug for an
 * hour.
 *
 * `ok` is silence on purpose: a folder that scanned clean needs no line.
 */
export function modelDirScanNote(status: ScannedDir['status'] | null | undefined): string {
  if (status === 'truncated') {
    return 'This folder is too big to scan completely. Only the first files were read; pick a folder that holds just your models.'
  }
  if (status === 'unreachable') {
    return 'This folder cannot be reached right now (drive disconnected or path missing). Models in it are hidden until it is back.'
  }
  // P3, 7.4: this used to fall into the sentence above, which sent him looking
  // for an unplugged drive while the drive was plugged in and the path was
  // spelled right. Rust reports the reason now, so the panel can name it.
  if (status === 'denied') {
    return 'LU is not allowed to read that folder. The path is there; the account this app runs as has no access to it. Pick a folder your own account owns, or grant this app access to that one.'
  }
  if (status === 'unusable') {
    return 'This path is not a folder LU can read.'
  }
  return ''
}

/**
 * What became of the folder, in one line.
 *
 * A path the OS cannot use, or a drive that is not there, used to be silence:
 * no models, no file, no word about it. And image and video are a different
 * question from chat, because that inventory comes out of ComfyUI's own lists,
 * so LU can only hand ComfyUI the folder. On the Mac it cannot even do that:
 * local media there is MLX and LU never starts a ComfyUI, so promising one
 * would be a lie (Rust answers `unsupported` for that host).
 */
function CustomModelDirNote({ result }: { result: CustomModelDirResult }) {
  // Zwei Toene, kein dritter (lib/hinweis.ts). Die ersten beiden Lagen sind
  // ein Pfad, aus dem nichts gelesen werden kann: da muss jemand ran, also
  // Fehlerton. Die anderen beiden erklaeren nur, was LU an ComfyUI weitergibt,
  // und bleiben ruhig. Frueher trugen die ersten beiden Gelb, was sie
  // zwischen "egal" und "kaputt" haengen liess.
  const cls = "t-micro leading-relaxed"
  if (result.status === 'unusable') {
    return (
      <div className={`${cls} ${HINWEIS_TEXT.fehler}`}>
        That is not a full path, so nothing can be read from it. Use a complete path such as <code className="font-mono">C:\AI\Models</code> or <code className="font-mono">/mnt/models</code>. A leading <code className="font-mono">~</code> is a shell shorthand the app does not expand.
      </div>
    )
  }
  if (result.status === 'unreachable') {
    return (
      <div className={`${cls} ${HINWEIS_TEXT.fehler}`}>
        LU cannot read that folder. Check that the drive is connected and the path is spelled the way the system spells it.
      </div>
    )
  }
  if (result.status === 'denied') {
    return (
      <div className={`${cls} ${HINWEIS_TEXT.fehler}`}>
        LU is not allowed to read that folder. The drive is connected and the path is right; the account this app runs as has no access to it. Pick a folder your own account owns, or grant this app access to that one.
      </div>
    )
  }
  if (result.status === 'unsupported') {
    return (
      <div className={`${cls} ${HINWEIS_TEXT.ruhig}`}>
        Chat models in this folder are read. Image and video on the Mac run on Apple MLX, not ComfyUI, so image models in this folder are not picked up. Install those in the Model Manager, under Image.
      </div>
    )
  }
  if (result.status === 'unknown') return null
  return (
    <div className={`${cls} ${HINWEIS_TEXT.ruhig}`}>
      {result.folders.length > 0
        ? <>Image and video: LU passes <code className="font-mono">{result.folders.join(', ')}</code> from this folder to ComfyUI. LU re-reads the subfolders every time it starts ComfyUI, so a subfolder you add later arrives with the next start. Only a ComfyUI that LU starts gets them.</>
        : <>Image and video models in this folder stay invisible: ComfyUI lists only its own folders. Name the subfolders like ComfyUI does (<code className="font-mono">checkpoints</code>, <code className="font-mono">loras</code>, <code className="font-mono">vae</code>, …) and LU hands them over the next time it starts ComfyUI.</>}
    </div>
  )
}

// ── Import models from Ollama / LM Studio ──────────────────────
// Discord feedback 2026-08-16: users with existing local models should not
// download them a second time. The backend hard links the GGUF into the app
// models dir, zero copy; Ollama and LM Studio keep working untouched.

// ── Storage, row 2: LM Studio's folder ────────────────────
//
// Read-only on purpose. LU does not own this folder and cannot move it, so a
// field here would be a lie with a Browse button on it. What the user needs is
// the answer to "is THIS the folder I was about to set", and that is a path
// and a sentence about who owns it.

export function LmStudioFolderSetting() {
  // null = not asked yet. Distinguished from "not installed" so the row never
  // flashes the wrong verdict for the length of one backend round trip.
  const [dir, setDir] = useState<LmStudioModelDir | null>(null)
  useEffect(() => {
    let alive = true
    void lmStudioModelDir().then((d) => { if (alive) setDir(d) })
    return () => { alive = false }
  }, [])

  const path = lmStudioFolderPath(dir)
  return (
    <div className="set-block space-y-1">
      <p className="t-body text-gray-700 dark:text-gray-300">LM Studio folder</p>
      {path && (
        <code data-testid="lmstudio-folder-path" className="block t-micro text-gray-700 dark:text-gray-300 font-mono break-all select-text">{path}</code>
      )}
      <div data-testid="lmstudio-folder-note" className="t-micro text-gray-500 leading-relaxed">
        {lmStudioFolderNote(dir)}
      </div>
    </div>
  )
}

// ── Storage, row 3: Ollama ────────────────────────────────
//
// No path at all, and that is the point of the row. Ollama keeps its models in
// a content-addressed blob store under names no human picked, so there is
// nothing to set and nothing worth printing; what there IS is a way to link
// those blobs into LU, which is the scan below.

export function ImportLocalModels() {
  const [candidates, setCandidates] = useState<import('../../api/engine').ImportCandidate[] | null>(null)
  const [scanning, setScanning] = useState(false)
  const [busyPath, setBusyPath] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})

  async function scan() {
    setScanning(true)
    setErrors({})
    try {
      const { listImportableModels } = await import('../../api/engine')
      setCandidates(await listImportableModels())
    } catch (e) {
      setCandidates([])
      setErrors({ scan: String(e) })
    } finally {
      setScanning(false)
    }
  }

  async function doImport(c: import('../../api/engine').ImportCandidate) {
    setBusyPath(c.path)
    setErrors((prev) => { const next = { ...prev }; delete next[c.path]; return next })
    try {
      const { importLocalModel, listBundledModels } = await import('../../api/engine')
      await importLocalModel(c.path, c.name)
      await listBundledModels()
      setCandidates((prev) => prev?.map((x) => x.path === c.path ? { ...x, already_imported: true } : x) ?? prev)
    } catch (e) {
      setErrors((prev) => ({ ...prev, [c.path]: String(e) }))
    } finally {
      setBusyPath(null)
    }
  }

  return (
    <div className="set-block space-y-2">
      <p className="t-body text-gray-700 dark:text-gray-300">Ollama</p>
      <div data-testid="ollama-store-note" className="t-micro text-gray-500 leading-relaxed">
        Ollama keeps its own model store. LU pulls Ollama models with <code className="font-mono">ollama pull</code>; a folder cannot be set here.
      </div>
      <div className="t-micro text-gray-500 leading-relaxed">
        Already have models in Ollama or LM Studio? Link them into LU without downloading or copying anything. The file stays where it is; both apps keep working.
      </div>
      <button
        onClick={scan}
        disabled={scanning}
        className="set-btn"
      >
        {scanning ? 'Scanning…' : 'Scan for local models'}
      </button>
      {errors.scan && <div className="t-micro text-red-400">{errors.scan}</div>}
      {/* Welle 3, Listen-Ladezustand 4 von 4: waehrend des Scans stand hier
          nichts, der Knopf sagte „Scanning…" und darunter blieb es leer, bis
          die Liste da war und den Rest der Sektion nach unten schob. Das
          Skelett haelt den Platz, den die Kandidatenzeilen einnehmen. */}
      {scanning && <ImportScanSkeleton />}
      {candidates !== null && !errors.scan && !scanning && (
        candidates.length === 0 ? (
          <div className="t-micro text-gray-500">No importable models found. Looked in the Ollama store and the LM Studio models folder.</div>
        ) : (
          <div className="space-y-1">
            {candidates.map((c) => (
              <div key={c.path}>
                <div className="flex items-center gap-2">
                  <span className="flex-1 t-micro text-gray-700 dark:text-gray-300 font-mono truncate" title={c.path}>{c.name}</span>
                  <span className="t-micro text-gray-500 uppercase">{c.source}</span>
                  <span className="t-micro text-gray-500">{formatBytes(c.size)}</span>
                  {c.already_imported ? (
                    <span className="t-micro text-green-500">Imported</span>
                  ) : (
                    <button
                      onClick={() => doImport(c)}
                      disabled={busyPath === c.path}
                      className="set-btn"
                    >
                      {busyPath === c.path ? 'Linking…' : 'Import'}
                    </button>
                  )}
                </div>
                {errors[c.path] && <div className="t-micro text-red-400 leading-snug">{errors[c.path]}</div>}
              </div>
            ))}
          </div>
        )
      )}
    </div>
  )
}

// ── ComfyUI Settings ────────────────────────────────────────────

/**
 * Antwort von `comfyui_status` (`src-tauri/src/commands/process.rs:1989`).
 *
 * Der Typ stand als Ganzes schon da, als der inline notierte Zustandstyp von
 * `useState` eine Zeile weiter unten. Nur der Weg dorthin trug `any`, und der
 * hat zwei Abweichungen zugedeckt, die beide nachgemessen sind:
 *
 *  1. `path` ist auf der Rust-Seite `Option<String>`, kommt also als `null`
 *     an, nicht als `undefined`. Der Zustandstyp sagte `path?: string`; ein
 *     `null` haette dort nie hineingedurft, und `any` hat es hineingelassen.
 *     Beide Lesestellen (`status?.path || ''`) vertragen `null` ohnehin.
 *  2. Der Dev-Server, den der Browser-Modus statt Tauri anspricht, sendet von
 *     den zehn Schluesseln nur sechs (`dev-server/comfy.ts:461`): `stalled`,
 *     `complete`, `port`, `host` und `isLocal` fehlen dort. Deshalb sind sie
 *     hier optional, im Browser sind sie wirklich nicht da.
 */
interface ComfyStatusResponse {
  running: boolean
  /** It runs and is too busy to answer: a render (A209). */
  busy?: boolean
  found: boolean
  /** Tauri sendet immer; der Dev-Server nur `running`/`starting`/`found`/`path`. */
  starting?: boolean
  stalled?: boolean
  complete?: boolean
  /** `null`, solange kein Pfad gespeichert ist, auch bei `found: true`. */
  path?: string | null
  port?: number
  host?: string
  isLocal?: boolean
  /** Final review 19.09.2026 (B2): whether THIS app may treat the ComfyUI on
   *  the configured port as its own, per the one shared decision
   *  (`classify_comfyui_ownership` in `process.rs`) the status panel and
   *  Update's confirm dialog both read. `running` alone cannot tell an
   *  instance LU started from one merely answering on the port, and a plain
   *  "is there a live child handle from THIS run" is not enough either: a
   *  ComfyUI LU started in an earlier session and never lost track of
   *  (T-68's orphan, exactly what a live ComfyUI looks like after every app
   *  restart) still counts as ours. box-gruen/n9 punkt 87 found real damage
   *  in the first gap (a foreign ComfyUI read as plain "Running") and the
   *  final review found the second one (an own, orphaned ComfyUI wrongly
   *  read as foreign after a restart, blocking Update on the customer's own
   *  process). */
  ownedByApp?: boolean
  /** 3.0.9: the "Start ComfyUI when LU starts" switch (`comfy_boot_plan` in
   *  `process.rs`). Off unless the user turned it on or LU installed this
   *  ComfyUI itself; a ComfyUI LU only found is no longer started at launch.
   *  The dev server does not send it. */
  autostart?: boolean
}

/** Antwort von `comfyui_last_output` (`process.rs`). Alle vier Schluessel
 *  immer gesetzt; `lines` ist `[]` statt `null`, wenn nichts anliegt. Im
 *  Browser-Modus existiert die Route nicht, der Aufruf wirft dann. */
interface ComfyLastOutput {
  lines: string[]
  exited: boolean
  envBroken: boolean
  /** Der Befund des Installers zu genau diesem Absturz, leer wenn er keinen
   *  hat (Ticket 007). Er sticht den allgemeinen Reparatursatz, siehe
   *  `comfyCrashAdvice`. */
  hint: string
}

/** box-gruen/n9 Punkt 87 (ENG-18): "Update ComfyUI" used to start
 *  "Installing ComfyUI…" the moment it was clicked, no question asked, even
 *  with a live ComfyUI on the port -- the same shape as the Trainer's
 *  reinstall dialog (`SpecialIntentControls.tsx`'s `TrainerReinstallModal`)
 *  fixes for that button: a real Modal (X and Escape both close it, per the
 *  house rule), plain English about what happens and what does not, the
 *  folder named as read-only text, and the backend command is only ever
 *  called from `onConfirm`. */
function ComfyUpdateConfirmModal({
  open,
  onClose,
  path,
  onConfirm,
}: {
  open: boolean
  onClose: () => void
  path: string
  onConfirm: () => void
}) {
  return (
    <Modal open={open} onClose={onClose} title="Update ComfyUI?">
      <div className="space-y-4 text-sm text-gray-700 dark:text-gray-300">
        <p className="t-body leading-relaxed text-gray-700 dark:text-gray-300">
          This pulls the latest ComfyUI and reinstalls its Python packages. It can take a few minutes. If ComfyUI is running and this app started it, it will be stopped first; a ComfyUI this app did not start blocks the update instead. ComfyUI starts again when the update is done.
        </p>
        {path && <p className="t-label text-gray-500 text-center">ComfyUI folder: {path}</p>}
        <ModalActions>
          <ModalButton variant="quiet" onClick={onClose} data-autofocus>
            Cancel
          </ModalButton>
          <ModalButton variant="primary" onClick={onConfirm}>
            Update
          </ModalButton>
        </ModalActions>
      </div>
    </Modal>
  )
}

export function ComfyUISettings() {
  const [status, setStatus] = useState<ComfyStatusResponse | null>(null)
  // Why the last start attempt did not stick. The button used to swallow this
  // whole (E16): on a box with no ComfyUI python environment, Start answered
  // "started", the panel went back to `Stopped`, and six minutes later there
  // was still no reason anywhere on screen while the traceback sat in our own
  // ring buffer. An error is not allowed to be silence.
  const [startError, setStartError] = useState('')
  // How ComfyUI ended on its own, until it runs again (GH #368, A209).
  const [endedLine, setEndedLine] = useState('')
  // 3.0.7: the line ComfyUI prints at start to say what it runs on. After a
  // switch of the ComfyUI GPU mode this is where the user sees it took.
  const [deviceLine, setDeviceLine] = useState('')
  const [loading, setLoading] = useState(true)
  const [customPath, setCustomPath] = useState('')
  const [pathError, setPathError] = useState('')
  const [pathSuccess, setPathSuccess] = useState(false)
  const [customPort, setCustomPort] = useState('')
  const [portSuccess, setPortSuccess] = useState(false)
  const [portError, setPortError] = useState('')
  const [customHost, setCustomHost] = useState('')
  const [hostError, setHostError] = useState('')
  const [hostSuccess, setHostSuccess] = useState(false)
  // box-gruen/n9 Punkt 87 (ENG-18): the confirmation dialog for "Update
  // ComfyUI". Closed by default; opened only by the button below, and the
  // backend call itself only ever runs from the dialog's own Update button.
  const [updateConfirmOpen, setUpdateConfirmOpen] = useState(false)
  // K2 (final review 19.09.2026): two fast clicks on the dialog's own Update
  // button, before React re-renders it away, could otherwise fire
  // `runUpdate()` twice. `COMFY_JOB`'s lock in Rust would answer the second
  // one with "already_installing" and cause no real harm, but a ref that
  // reset only when the dialog re-opens is one line cheaper than relying on
  // that. A ref, not state: the guard must take effect on the very first
  // click, before any re-render.
  const updateConfirmedRef = useRef(false)
  // A13 (Windows counter-check 2026-09-02): install, update and repair used to
  // keep their phase, their log lines and their byte counters in this
  // component. Switching to another settings section threw all of it away
  // while pip kept running, and coming back showed an empty panel. The run now
  // reports into a store that outlives the mount, and this panel is a reader.
  const installPhase = useComfyInstallStore((s) => s.phase)
  const installLogs = useComfyInstallStore((s) => s.logs)
  const installErr = useComfyInstallStore((s) => s.error)
  // #162: size, rate and remaining time in the bracket next to the spinner.
  const installDl = useComfyInstallStore((s) => s.dl)
  const cancelling = useComfyInstallStore((s) => s.cancelling)
  const installNotice = useComfyInstallStore((s) => s.notice)
  // A15 review: every closing line used to be amber, so a repair that simply
  // worked reported itself in the colour of a warning.
  const installNoticeKind = useComfyInstallStore((s) => s.noticeKind)
  const clearInstallNotice = useComfyInstallStore((s) => s.clearNotice)
  // A failed run must not be a dead end. The phase stays `error` until
  // something clears it, and with the state outliving the mount the old escape
  // hatch (leave the section, lose the useState) is gone. So the start buttons
  // stay reachable on `error` too, and the card carries a Dismiss.
  const installIdle = installPhase === 'idle' || installPhase === 'error'

  // Der Beobachter unten liest `running` und `stalled` von hier, statt eine
  // zweite comfyui_status-Schleife aufzumachen: die Abfrage ist eine
  // HTTP-Probe mit 3 s Frist, und sie raeumt nebenbei den Kindhandle ab.
  //
  // Ein Spiegel und nicht der Zustand selbst, weil der Beobachter zwischen
  // zwei Renderdurchgaengen tickt: ein setState waere fuer ihn noch nicht da,
  // und er wuerde auf einer Antwort arbeiten, die schon ueberholt ist.
  // Geschrieben wird er an den zwei Stellen, die ueber diese beiden Felder
  // entscheiden, dem Statuspoll und dem Stop-Knopf.
  const statusNow = useRef<ComfyStatusResponse | null>(null)
  // Zaehlt die Antworten des Backends, damit der Beobachter eine Antwort von
  // NACH dem Startklick von der Aufnahme davor unterscheiden kann.
  const statusTick = useRef(0)
  // Die Generation des laufenden Startversuchs. Ein zweiter Klick, ein Stop
  // und das Ummounten zaehlen sie hoch, und ein Beobachter mit einer alten
  // Nummer sagt nichts mehr.
  const startWatch = useRef(0)
  useEffect(() => () => { startWatch.current += 1 }, [])

  useEffect(() => {
    let cancelled = false
    const check = async () => {
      try {
        const { backendCall, setComfyPort, setComfyHost } = await import('../../api/backend')
        const s = await backendCall<ComfyStatusResponse>('comfyui_status')
        if (!cancelled) {
          statusNow.current = s
          statusTick.current += 1
          setStatus(s)
          // Mirror backend truth into the frontend URL builder so subsequent
          // fetch() calls hit the right machine immediately, no restart needed.
          if (typeof s?.port === 'number' && s.port > 0) setComfyPort(s.port)
          if (typeof s?.host === 'string' && s.host.trim()) setComfyHost(s.host)
        }
      } catch {
        // Level (a): silent on purpose. This is the 5 s status poll below, and
        // a failed probe simply means the panel keeps showing the last known
        // state until the next tick. Every USER action in this panel (start,
        // stop, install, set port) reports its own failure; a poll that missed
        // one beat is not something to interrupt anyone about.
      }
      if (!cancelled) setLoading(false)
    }
    check()
    const interval = setInterval(check, 5000)
    // GH #368 (A209): an end shows at once, with what happened to it.
    const offEnded = onComfyEnded((end) => {
      setEndedLine(comfyCrashText(end))
      void check()
    })
    return () => { cancelled = true; clearInterval(interval); offEnded() }
  }, [])
  const comfyIsUp = status?.running === true
  useEffect(() => { if (comfyIsUp) setEndedLine('') }, [comfyIsUp])

  // Read the Device line once per run of our own ComfyUI. The ring buffer
  // holds only what LU's own child printed, so a ComfyUI started elsewhere is
  // not asked. A stop clears the line, and the next run is read afresh.
  const ownRunning = !!status?.running && status?.ownedByApp !== false
  useEffect(() => {
    if (!ownRunning) { setDeviceLine(''); return }
    if (deviceLine) return
    let cancelled = false
    void (async () => {
      try {
        const { backendCall } = await import('../../api/backend')
        const out = await backendCall<ComfyLastOutput>('comfyui_last_output')
        if (!cancelled) setDeviceLine(comfyDeviceLine(out?.lines))
      } catch {
        // Level (a): the status poll runs again in 5 s and this with it.
      }
    })()
    return () => { cancelled = true }
  }, [ownRunning, deviceLine, status])

  /** Auf den Absturz warten, der nach dem Spawn kommt.
   *
   *  P3: eine ComfyUI-Kopie mit fehlendem Modul starb beim Start, und in der
   *  Oberflaeche kam GAR KEINE Meldung. Rust schaut 2 s zu (process.rs), hier
   *  stand ein einziges setTimeout ueber 6 s, und ComfyUI importiert 20 bis 60
   *  Sekunden lang, bevor es den Port bindet. Wer dazwischen stirbt, ist zu
   *  spaet fuer beide, und danach fragt niemand mehr.
   *
   *  Ein Fenster hochzudrehen haette das nur verschoben. Der Beobachter haengt
   *  jetzt am Startversuch statt an einem Augenblick und hoert auf, sobald
   *  einer dieser Punkte eintritt:
   *
   *  - der Port antwortet (`running`): fertig, keine Meldung,
   *  - der Start haengt so lange, dass Rust ihn `stalled` nennt: die Zeile
   *    unter dem Status uebernimmt, und der Beobachter braucht kein eigenes
   *    Zeitbudget und damit keine zweite Zahl neben COMFY_STARTING_GRACE_SECS,
   *  - der Nutzer drueckt Stop oder noch einmal Start, oder das Panel geht:
   *    die Generation stimmt nicht mehr,
   *  - das Kind ist weg: melden.
   *
   *  `exited` allein reicht nicht als Beweis: es ist auch wahr, wenn LU gar
   *  keinen Prozess haelt, also bei einem adoptierten Waisen und bei einem
   *  entfernten Host. Deshalb zaehlt nur eine Statusantwort, die NACH diesem
   *  Startklick eingetroffen ist. */
  const watchForLateCrash = async (generation: number) => {
    const { backendCall } = await import('../../api/backend')
    const tickAtStart = statusTick.current
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 2000))
      if (startWatch.current !== generation) return
      // Noch keine frische Statusantwort: `exited` waere jetzt nur die
      // Aufnahme von vor dem Start.
      if (statusTick.current <= tickAtStart) continue
      const s = statusNow.current
      if (s?.running || s?.stalled) return
      let out: ComfyLastOutput | null = null
      try {
        out = await backendCall<ComfyLastOutput>('comfyui_last_output')
      } catch { continue }
      if (startWatch.current !== generation) return
      if (!out?.exited) continue
      // Ticket 007: welcher Satz unter die Ausgabe gehoert, entscheidet
      // comfyCrashAdvice fuer beide Oberflaechen. Vorher stand der
      // allgemeine Satz hier fest verdrahtet, und der konkrete Hinweis
      // aus dem Einordner des Installers erreichte den Kunden nie.
      setStartError(comfyStartupError(COMFY_START_FAILED, out.lines, comfyCrashAdvice(out)))
      return
    }
  }

  const handleStart = async () => {
    setStartError('')
    // Die gruene Zeile eines beendeten Laufs ist keine Aussage mehr ueber das,
    // was gerade passiert. Sie stand im Testbericht neben einem Start, der
    // abgestuerzt war, und sagte weiter "ComfyUI is ready".
    clearInstallNotice()
    const generation = ++startWatch.current
    try {
      const { backendCall } = await import('../../api/backend')
      await backendCall('start_comfyui')
      setStatus(prev => prev ? { ...prev, starting: true } : null)
      void watchForLateCrash(generation)
    } catch (err) {
      // Hier braucht es keine neue Generation: die Nummer ist eine Zeile
      // weiter oben schon gestiegen, also ist ein Beobachter aus einem
      // frueheren Versuch bereits abgeloest, und fuer diesen hier wurde nie
      // einer gestartet.
      const message = err instanceof Error ? err.message : String(err)
      // P3, 7.2: ein Absturz binnen der zwei Sekunden, die Rust zuschaut, wirft
      // hier heraus. Ein Wurf plant keinen Beobachter, also erreichte der Satz
      // ueber die Visual-C++-Laufzeit den Kunden nur, wenn ComfyUI eine Sekunde
      // laenger durchgehalten hatte. Derselbe Einordner, dieselbe Route, eine
      // Zeile spaeter.
      let out: ComfyLastOutput | null = null
      try {
        const { backendCall } = await import('../../api/backend')
        out = await backendCall<ComfyLastOutput>('comfyui_last_output')
      } catch {
        // Ohne die Ausgabe bleibt es bei dem, was der Wurf selbst sagt. Das
        // ist die Meldung aus `comfy_startup_failure` und die traegt den
        // Traceback bereits.
      }
      setStartError(comfyStartThrowText(message, out))
    }
  }

  // GH #98: rebuild the ComfyUI venv (fresh isolated env, ~2 GB) through the
  // same status contract the installer uses, so the progress card just works.
  const handleRepair = async () => {
    setStartError('')
    await useComfyInstallStore.getState().runRepair()
  }

  // One button for every long run this panel starts. Rust checks the same flag
  // in every step of the installer and of the repair, so the run stops at the
  // next step boundary; until it does, the panel says it is cancelling instead
  // of pretending the click did nothing.
  const handleCancelInstall = () => {
    void useComfyInstallStore.getState().cancel()
  }

  // box-gruen/n9 Punkt 87 (ENG-18): the button used to call runUpdate()
  // directly and unconditionally. A ComfyUI this app never started answering
  // on the port is caught here, before the dialog even opens, so the click
  // reads as a plain message instead of a start-then-cancel round trip; the
  // backend (`update_comfyui`) checks the same thing again and is the real
  // gate (defense in depth), since the status here is only ever a mirror of
  // the last 5 s poll.
  //
  // Final review 19.09.2026 (B2): this used to ask `processAlive === false`,
  // which only answers for a live handle from THIS run. A ComfyUI LU started
  // in an earlier session (T-68's orphan, exactly what a live ComfyUI looks
  // like after every app restart) then read as foreign, blocking Update on
  // the customer's own process with an untrue message. `ownedByApp` asks the
  // one question that actually matters: would the backend's own guard
  // (`ensure_comfyui_stopped_for_update`) stop this, or refuse it.
  const handleUpdateClick = () => {
    if (status?.running && status?.ownedByApp === false) {
      setStartError('A ComfyUI this app did not start is using this folder. Close that ComfyUI first, then try Update ComfyUI again.')
      return
    }
    updateConfirmedRef.current = false
    setUpdateConfirmOpen(true)
  }

  const handleConfirmUpdate = () => {
    if (updateConfirmedRef.current) return
    updateConfirmedRef.current = true
    setUpdateConfirmOpen(false)
    setStartError('')
    void useComfyInstallStore.getState().runUpdate()
  }

  const handleStop = async () => {
    setStartError('')
    // Ohne diese Zeile erfindet der Restart-Knopf einen Absturz: nach einem
    // Stop haelt LU keinen Prozess mehr, comfyui_last_output antwortet
    // `exited: true` mit den Zeilen des vorigen Laufs, und der Ringpuffer wird
    // erst beim naechsten Start geleert.
    startWatch.current += 1
    try {
      const { backendCall } = await import('../../api/backend')
      await backendCall('stop_comfyui')
      statusNow.current = statusNow.current ? { ...statusNow.current, running: false } : null
      setStatus(prev => prev ? { ...prev, running: false } : null)
    } catch (e) {
      // Level (c): a stop that failed leaves the panel showing "running", which
      // is the truth, but without this line the button reads as a dud. Same
      // channel as the start failure, right under the same pair of buttons.
      setStartError(withDetail('ComfyUI did not stop. It may still be running, try again, or close it in its own window.', e))
    }
  }

  const handleSetPath = async () => {
    if (!customPath.trim()) return
    setPathError('')
    setPathSuccess(false)
    // Die Zeile nennt einen Ordner. Nach dem Wechsel redet sie ueber eine
    // andere Installation als die, die im Feld steht.
    clearInstallNotice()
    try {
      const { backendCall } = await import('../../api/backend')
      await backendCall('set_comfyui_path', { path: customPath.trim() })
      setPathSuccess(true)
      setStatus(prev => prev ? { ...prev, found: true, path: customPath.trim() } : { running: false, found: true, path: customPath.trim() })
      setTimeout(() => setPathSuccess(false), 3000)
    } catch (err) {
      setPathError(err instanceof Error ? err.message : 'Invalid path, main.py not found')
    }
  }

  if (loading) {
    return <div className="flex items-center gap-2 t-micro text-gray-500"><Loader2 size={12} className="animate-spin" /> Checking...</div>
  }

  return (
    <div>
      {/* Status */}
      <div className="set-row">
        <span className="t-body text-gray-700 dark:text-gray-300">Status</span>
        <div className="flex items-center gap-1.5">
          {/* Derselbe Punkt wie ueberall (lib/hinweis.ts): laeuft ist gruen,
              antwortet nicht mehr ist rot, alles andere grau. Der Punkt stand
              hier vorher auf Orange, sobald ComfyUI ueberhaupt gefunden war,
              und hat damit ein installiertes, gestopptes ComfyUI wie einen
              Zwischenfall aussehen lassen. */}
          <div className={`w-1.5 h-1.5 rounded-full ${status?.running ? PUNKT_FARBE.an : status?.stalled ? PUNKT_FARBE.kaputt : PUNKT_FARBE.aus}`} />
          <span className="t-micro text-gray-500">
            {/* box-gruen/n9 Punkt 87 (ENG-18): "Running" alone does not say
                WHOSE ComfyUI is on the port. `ownedByApp === false` while
                `running` is true means a copy started outside LU, exactly
                the shape a foreign "Update ComfyUI" click damaged for real
                on a Windows box. Kept to the strict `=== false` check so a
                path that simply never sends the field (undefined) still
                reads as plain "Running", not a false alarm.

                Final review 19.09.2026 (B2): this used to key off
                `processAlive`, which only answers for a live handle from
                THIS run and reads LU's own orphaned ComfyUI from an earlier
                session as foreign after every app restart.
                `ownedByApp` is the backend's one shared answer instead. */}
            {status?.running ? (status?.ownedByApp === false ? 'Running (started outside LU)' : status?.busy ? 'Running, busy' : 'Running')
              : status?.stalled ? 'Not responding'
              : status?.starting ? 'Starting'
              : status?.found ? 'Stopped' : 'Not Installed'}
          </span>
        </div>
      </div>
      {ownRunning && deviceLine && (
        <p className="t-micro font-mono text-gray-600 dark:text-gray-300 truncate" title={deviceLine} data-testid="comfy-device-line">
          {deviceLine}
        </p>
      )}

      {startError && (
        <pre role="alert" className="whitespace-pre-wrap break-words t-micro leading-relaxed text-red-400 bg-red-500/[0.06] border border-red-500/20 rounded p-2 max-h-40 overflow-y-auto">
          {startError}
        </pre>
      )}
      {endedLine && !startError && !status?.running && (
        <p role="status" className={`t-micro ${HINWEIS_TEXT.ruhig}`} data-testid="comfy-ended-line">{endedLine}</p>
      )}
      {/* Ein Start, der nicht ankommt, ist der Fehlerton und nicht der halbe:
          hier muss jemand ins Protokoll sehen, sonst bleibt ComfyUI stehen. */}
      {status?.stalled && !startError && (
        <p role="alert" className={`t-micro ${HINWEIS_TEXT.fehler}`}>
          ComfyUI has been starting for a while without answering on its port. Use Show output below to see what it printed.
        </p>
      )}

      {/* Host - editable (supports remote ComfyUI: Docker, LAN, homelab) */}
      <div className="set-block space-y-1">
        <span className="t-body text-gray-700 dark:text-gray-300">Host</span>
        <div className="flex gap-1.5">
          <input
            type="text"
            value={customHost || status?.host || 'localhost'}
            onChange={e => { setCustomHost(e.target.value); setHostError(''); setHostSuccess(false) }}
            placeholder="localhost or server-ip"
            className="set-field flex-1 font-mono"
          />
          <button
            onClick={async () => {
              const host = customHost.trim()
              if (!host) { setHostError('Host required'); return }
              setHostError('')
              setHostSuccess(false)
              try {
                const { backendCall, setComfyHost } = await import('../../api/backend')
                await backendCall('set_comfyui_host', { host })
                setComfyHost(host)
                setHostSuccess(true)
                setStatus(prev => prev ? { ...prev, host, isLocal: ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host.toLowerCase()) } : null)
                setTimeout(() => setHostSuccess(false), 3000)
              } catch (err) {
                setHostError(err instanceof Error ? err.message : 'Invalid host')
              }
            }}
            disabled={!customHost.trim() || customHost.trim() === status?.host}
            className="set-btn"
          >
            Set
          </button>
        </div>
        {hostError && <p className="t-micro text-red-400">{hostError}</p>}
        {hostSuccess && <p className="t-micro text-green-400">Host saved. Restart ComfyUI to apply.</p>}
        {/* Nichts ist kaputt: der Nutzer hat einen fremden Host eingetragen
            und erfaehrt, was LU dort nicht kann. Ruhiger Ton. */}
        {status?.host && !status?.isLocal && (
          <p className={`t-micro ${HINWEIS_TEXT.ruhig}`}>Remote ComfyUI, start/stop/install not available from LU. Manage the process on the server.</p>
        )}
      </div>

      {/* Path - editable (LOCAL ONLY: remote ComfyUI manages its own path) */}
      {status?.isLocal !== false && (
      <div className="set-block space-y-1">
        <span className="t-body text-gray-700 dark:text-gray-300">Path</span>
        <div className="flex gap-1.5">
          <input
            type="text"
            value={customPath || status?.path || ''}
            onChange={e => { setCustomPath(e.target.value); setPathError(''); setPathSuccess(false) }}
            placeholder={comfyPathPlaceholder(isWindows())}
            className="set-field flex-1 font-mono"
          />
          <button
            onClick={handleSetPath}
            disabled={!customPath.trim() || customPath.trim() === status?.path}
            className="set-btn"
          >
            Connect
          </button>
        </div>
        {/* C80: the field alone does nothing; GitHub #230 read it as saved. */}
        {customPath.trim() && customPath.trim() !== status?.path && !pathError && !pathSuccess && (
          <p className={`t-micro ${HINWEIS_TEXT.ruhig}`} data-testid="comfy-path-connect-hint">{COMFY_PATH_CONNECT_HINT}</p>
        )}
        {pathError && <p className="t-micro text-red-400">{pathError}</p>}
        {pathSuccess && <p className="t-micro text-green-400">Path set successfully</p>}
      </div>
      )}

      {/* GH #183: which folder LU writes into per kind of model, and why. */}
      {status?.isLocal !== false && <ComfyFolderTargets path={status?.path} running={status?.running} />}

      {/* Port - editable */}
      <div className="set-block space-y-1">
        <span className="t-body text-gray-700 dark:text-gray-300">Port</span>
        <div className="flex gap-1.5">
          <input
                aria-label="Port"
            type="number"
            value={customPort || status?.port || 8188}
            onChange={e => { setCustomPort(e.target.value); setPortSuccess(false) }}
            placeholder="8188"
            className="set-field w-24 font-mono"
          />
          <button
            onClick={async () => {
              const port = parseInt(customPort)
              if (!port || port < 1 || port > 65535) return
              setPortError('')
              try {
                const { backendCall, setComfyPort } = await import('../../api/backend')
                await backendCall('set_comfyui_port', { port })
                setComfyPort(port)
                setPortSuccess(true)
                setTimeout(() => setPortSuccess(false), 3000)
              } catch (e) {
                // Level (c): the port was NOT saved. Without this the button
                // just fails to produce the green "Port saved" line, which is
                // indistinguishable from a slow save.
                setPortError(withDetail('The port was not saved. Pick a free port and try again.', e))
              }
            }}
            disabled={!customPort || parseInt(customPort) === (status?.port || 8188)}
            className="set-btn"
          >
            Set
          </button>
        </div>
        {portSuccess && <p className="t-micro text-green-400">Port saved. Restart ComfyUI to apply.</p>}
        {portError && (
          <p role="alert" className="t-micro text-red-500 dark:text-red-400 leading-snug whitespace-pre-line">
            {portError}
          </p>
        )}
      </div>

      {/* 3.0.9: at launch LU only connects to a ComfyUI that already runs.
          Box click-through 27.10.2026: it used to start whatever install the
          disk search found, the user's own included, without asking. */}
      {status?.isLocal !== false && status?.found && (
        <InlineToggle
          label="Start ComfyUI when LU starts"
          hint="Off: LU uses a ComfyUI that is already running and starts this one only when you click Start or create something."
          enabled={status?.autostart === true}
          onChange={() => {
            const enabled = status?.autostart !== true
            void import('../../api/backend').then(({ backendCall }) => backendCall('set_comfyui_autostart', { enabled }))
              .then(() => setStatus(prev => prev ? { ...prev, autostart: enabled } : prev))
              .catch(() => { /* the next status poll shows what was actually saved */ })
          }}
        />
      )}

      {/* Controls, local host only (can't manage a remote process) */}
      {status?.isLocal !== false && (
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {status?.found && !status.running && (
          <button onClick={handleStart} className="set-btn">
            Start
          </button>
        )}
        {status?.running && (
          <button onClick={handleStop} className="set-btn text-red-600 dark:text-red-400">
            Stop
          </button>
        )}
        {status?.running && (
          <button
            onClick={async () => { await handleStop(); setTimeout(handleStart, 2000) }}
            className="set-btn"
          >
            Restart
          </button>
        )}
        {/* GH #98: a from-source install whose Python env broke (shared system
            Python, dead torch) needs a rebuild, not a re-install, pip reports
            broken packages as already satisfied. Rebuilds ComfyUI/venv.

            Blau, weil es in dieser Knopfreihe noch frei war: Gruen gehoert
            Start, Rot dem Stop, Lila der Installation, Grau dem Rest. Das Gelb,
            das hier stand, war keine Warnung, sondern nur die naechste freie
            Farbe, und es hat den Knopf wie einen Notfall aussehen lassen. */}
        {status?.found && !status?.running && installIdle && (
          <button onClick={handleRepair} title="Rebuild the Python environment in an isolated venv (~2 GB). Models, outputs and custom nodes are left alone." className="set-btn">
            Repair environment
          </button>
        )}
        {(!status?.found || status?.complete === false) && installIdle && (
          <button
            onClick={() => {
              // A user (Discord): let the Path field double as the install
              // target so the multi-GB install can land on another drive.
              // Empty field means the backend default (~/ComfyUI). On a carcass
              // re-install with no override, reuse the detected path so the
              // repair happens where the broken install lives.
              void useComfyInstallStore.getState().runInstall(customPath.trim() || status?.path || '')
            }}
            className="set-btn"
          >
            {/* "Re-install" only for a folder that is there and broken. With
                no ComfyUI at all the status also says complete: false, and the
                button read "Re-install ComfyUI" under "Not Installed"
                (Windows run, 28.11.2026). */}
            {status?.found && status?.complete === false ? 'Re-install ComfyUI' : 'Install ComfyUI'}
          </button>
        )}
        {status?.found && status?.complete !== false && installIdle && (
          // 2.5.8: the specialized local lanes (music / talking character /
          // motion) need node families that ship with current cores, this is
          // the one-click git pull + dependency refresh the lane errors point
          // to. Reuses the installer's status channel and log panel.
          <button
            onClick={handleUpdateClick}
            className="set-btn"
          >
            Update ComfyUI
          </button>
        )}
        {(!status?.found || status?.complete === false) && installIdle && (
          <p className="w-full t-micro text-gray-500">
            Installs to your home folder by default. Set Path above (e.g. D:\ComfyUI) to install on another drive.
          </p>
        )}
        {installNotice && installPhase === 'idle' && (
          <div className="w-full flex items-start gap-1.5">
            <p
              data-testid="comfy-install-notice"
              data-kind={installNoticeKind}
              // Ein 'warn' entsteht nur dort, wo der Lauf abgebrochen wurde
              // oder etwas nicht benutzt werden konnte, und jeder dieser
              // Saetze endet mit "lauf das nochmal". Das ist der Fehlerton,
              // nicht das Gelb, das frueher hier stand und die Zeile zwischen
              // fertig und kaputt haengen liess.
              className={`flex-1 t-micro leading-relaxed ${
                installNoticeKind === 'warn'
                  ? HINWEIS_TEXT.fehler
                  : 'text-emerald-600 dark:text-emerald-400'
              }`}
            >
              {installNotice}
            </p>
            {/* Review 03.09.: nothing ever put this line away, so one finished
                run kept unfolding the section on every visit for the rest of
                the session.

                A16 (A15-5): the counter-check reported the closing line as
                having no dismiss at all. It had one, a bare 10px X with the
                word only in the tooltip, standing beside a failed run whose
                dismiss is a labelled button reading "Dismiss". One of the two
                is findable and it was not this one. Same control, same word,
                and the X stays as the icon beside it. */}
            <button
              onClick={clearInstallNotice}
              aria-label="Dismiss this message"
              title="Dismiss"
              className="set-btn shrink-0"
            >
              <X size={9} /> Dismiss
            </button>
          </div>
        )}
        {installPhase !== 'idle' && (
          <div className="w-full mt-2 space-y-1">
            <div className="flex items-center gap-1.5 t-micro text-gray-700 dark:text-gray-300">
              {installPhase !== 'error' && <Loader2 size={10} className="animate-spin" />}
              <span>
                {cancelling && installPhase !== 'error'
                  ? 'Cancelling…'
                  : <>
                      {installPhase === 'checking' && 'Checking Python…'}
                      {installPhase === 'python' && 'Installing Python 3.12 (~30 MB)…'}
                      {installPhase === 'comfyui' && `Installing ComfyUI…${downloadSuffix(installDl)}`}
                      {installPhase === 'repair' && `Rebuilding the ComfyUI environment…${downloadSuffix(installDl)}`}
                      {installPhase === 'error' && 'Install failed'}
                    </>}
              </span>
              {installPhase === 'error' && (
                <button
                  onClick={() => useComfyInstallStore.getState().reset()}
                  title="Clear this message"
                  className="set-btn ml-auto"
                >
                  Dismiss
                </button>
              )}
              {(installPhase === 'comfyui' || installPhase === 'repair') && (
                <button
                  onClick={handleCancelInstall}
                  disabled={cancelling}
                  title={installPhase === 'repair' ? 'Stop the repair' : 'Stop the ComfyUI install'}
                  className="set-btn ml-auto text-red-600 dark:text-red-400"
                >
                  {cancelling ? 'Cancelling…' : 'Cancel'}
                </button>
              )}
            </div>
            {installLogs.length > 0 && (
              <div className="bg-black/50 rounded p-1.5 max-h-24 overflow-y-auto font-mono t-micro text-gray-500 space-y-0.5">
                {installLogs.slice(-6).map((log, i) => <div key={i} className="truncate">{log}</div>)}
              </div>
            )}
            {installErr && <p className="t-micro text-red-400 whitespace-pre-line">{installErr}</p>}
            {/* 3.1.3: git is missing, so the button that gets it, and then the
                same run starts again. */}
            {installPhase === 'error' && isGitMissing(installErr) && (
              <GitInstallButton onReady={() => void useComfyInstallStore.getState().again()} />
            )}
          </div>
        )}
      </div>
      )}
      {/* C80 (GitHub #230): a second, separate install next to the found one.
          Its own row: the button row above does not wrap. */}
      {status?.isLocal !== false && status?.found && status?.complete !== false && installIdle && (
        <SeparateComfyInstall
          currentPath={status?.path}
          onInstall={(target) => {
            clearInstallNotice()
            void useComfyInstallStore.getState().runInstall(target)
          }}
          buttonClassName="flex items-center gap-1 px-2 py-1 rounded t-micro bg-white/5 text-gray-400 hover:text-gray-200 hover:bg-white/10 transition-colors"
        />
      )}
      <ComfyUpdateConfirmModal
        open={updateConfirmOpen}
        onClose={() => setUpdateConfirmOpen(false)}
        path={status?.path || ''}
        onConfirm={handleConfirmUpdate}
      />
    </div>
  )
}

// ── Coding Agent (v2.5.0) Settings ──────────────────────────────

function CodexAgentSettings() {
  const { settings, updateSettings } = useSettingsStore()
  return (
    <>
      <p className="t-micro text-gray-500 pb-1">
        For the Coding agent. Everything stays on this computer unless a switch below allows the cloud.
      </p>

      {/* Architect / Editor split */}
      <InlineToggle
        label="Architect / Editor split"
        enabled={settings.codexArchitectMode}
        onChange={() => updateSettings({ codexArchitectMode: !settings.codexArchitectMode })}
        hint="One model plans the change, another one writes it."
      />
      <SettingRow label="Architect model" htmlFor="architect-model" hint="Empty = use the active coding agent model.">
        <input
          id="architect-model"
          type="text"
          value={settings.codexArchitectModel}
          onChange={(e) => updateSettings({ codexArchitectModel: e.target.value })}
          disabled={!settings.codexArchitectMode}
          placeholder="ollama::qwen-coder:32b"
          className="set-field w-[230px]"
        />
      </SettingRow>
      <InlineToggle
        label="Allow cloud architect models"
        enabled={settings.codexArchitectAllowCloud}
        onChange={() => updateSettings({ codexArchitectAllowCloud: !settings.codexArchitectAllowCloud })}
        hint="Off keeps the architect step fully local. On allows third-party endpoints (Anthropic, OpenAI, OpenRouter)."
      />

      {/* Repo-Map */}
      <InlineToggle
        label="Repo-Map injection"
        enabled={settings.codexRepoMapEnabled}
        onChange={() => updateSettings({ codexRepoMapEnabled: !settings.codexRepoMapEnabled })}
        hint="Gives the model an overview of the files in the project before it starts."
      />
      <div className={settings.codexRepoMapEnabled ? '' : 'opacity-40 pointer-events-none'}>
        <SliderControl
          label="Repo-Map top-N files"
          value={settings.codexRepoMapLimit}
          min={1}
          max={200}
          step={1}
          onChange={(v) => updateSettings({ codexRepoMapLimit: v })}
        />
      </div>

      {/* /loop, unlimited by default. The stop button and the loop bar above
          the composer are the brake; a number here is only for people who want
          a hard stop after N passes. */}
      <SettingRow label="Maximum /loop passes" hint="0 means unlimited: the loop keeps checking until it reports done or you stop it.">
        <input
          aria-label="Maximum /loop passes"
          type="number"
          min={0}
          value={settings.loopMaxPasses}
          onChange={(e) => updateSettings({ loopMaxPasses: Math.max(0, parseInt(e.target.value, 10) || 0) })}
          className="set-field w-24 text-right"
        />
      </SettingRow>

      {/* Stage + Review */}
      {/* Staging is the mode's call (Ask stages file edits for review). The
          switch that used to sit here no longer decided anything and only
          hid this one, bug hunt 01.10.2026 (C5). */}
      <InlineToggle
        label="Auto-apply changes staged in Ask mode"
        hint="They are written when the run finishes, no per-file clicking."
        enabled={settings.codexAutoApply}
        onChange={() => updateSettings({ codexAutoApply: !settings.codexAutoApply })}
      />
      <InlineToggle
        label="Code-Review mode (read-only)"
        hint="The agent reads and comments, it changes no file."
        enabled={settings.codexReviewMode}
        onChange={() => updateSettings({ codexReviewMode: !settings.codexReviewMode })}
      />
      <InlineToggle
        label="Confirm shell & code commands"
        hint="Prevents prompt-injection from auto-running commands."
        enabled={settings.codexConfirmShell}
        onChange={() => updateSettings({ codexConfirmShell: !settings.codexConfirmShell })}
      />
      {/* Cloud arm of the same gate, an opt-in since the owner's decision of
          2026-08-22: off by default, a cloud model runs like a local one, and
          Bypass really bypasses. Always shown, because it governs Agent mode
          too, which ignores the Codex-only toggle above. */}
      <InlineToggle
        label="Also confirm shell & code on an LU Cloud model"
        hint="When Agent or Coding runs on an LU Cloud model. Off by default, and it asks in Bypass too."
        enabled={settings.codexCloudConfirmOptIn}
        onChange={() => updateSettings({ codexCloudConfirmOptIn: !settings.codexCloudConfirmOptIn })}
      />
    </>
  )
}

// ── Main Component ──────────────────────────────────────────────
//
// 3.1.9: one page per topic. The rail on the left lists every page under its
// group, the account stands at its foot, the search above it knows every
// setting. Which pages exist and what they hold is data (settings-nav.ts);
// the JSX below renders the page that is open.

/** The page that was open last. Until 3.1.8 it held a tab (`oldPage`). */
const SETTINGS_TAB_KEY = 'lu-settings-tab'

/** The page a stored value means: a page, or a tab of an older version. */
export function storedPage(raw: string | null): SettingsPageId {
  if (raw === 'voice-remote') return firstPageOf('voice')
  const group = SETTINGS_GROUPS.find((g) => g.id === raw)
  if (group && !SETTINGS_PAGE_IDS.includes(raw as SettingsPageId)) return group.pages[0]
  return SETTINGS_PAGE_IDS.includes(raw as SettingsPageId) ? (raw as SettingsPageId) : 'appearance'
}

// GitHub #59, the old single "Reset to Defaults" button fired silently with
// no confirm and no feedback, so users reported it as "does nothing". Now:
// arm-then-confirm (second click within 4s), one button per group, and an
// explicit success line after the reset. The armed button changes its words,
// turns red and goes medium weight, and the first click writes nothing. The
// three signals are pinned by src/lib/__tests__/reset-arming-is-visible.test.ts.
//
// 3.1.9: the buttons stood at the foot of every tab. They have a section of
// their own now, so no page ends in a row of red.
function ResetSection() {
  // The arm records the group it was made on, so "still armed?" is a question
  // answered while rendering: a click armed on General can never confirm on
  // Agent (armedScopeFor, src/lib/reset-arming.ts).
  const [arm, setArm] = useState<ResetArm<SettingsTab>>(null)
  const [done, setDone] = useState<string | null>(null)
  const armTimer = useRef<number | null>(null)
  const doneTimer = useRef<number | null>(null)
  const tr = useT()

  useEffect(() => () => {
    if (armTimer.current) window.clearTimeout(armTimer.current)
    if (doneTimer.current) window.clearTimeout(doneTimer.current)
  }, [])

  const handleClick = (which: ResetArmScope, tab: SettingsTab) => {
    if (armTimer.current) window.clearTimeout(armTimer.current)
    if (armedScopeFor(arm, tab) !== which) {
      setArm({ scope: which, tab })
      armTimer.current = window.setTimeout(() => setArm(null), 4000)
      return
    }
    setArm(null)
    runSettingsReset(which, tab)
    const group = SETTINGS_GROUPS.find((g) => g.id === tab)
    setDone(which === 'all' ? translateNow('settings.reset.allDone') : translateNow('settings.reset.tabDone', { tab: group ? translateNow(group.label) : tab }))
    if (doneTimer.current) window.clearTimeout(doneTimer.current)
    doneTimer.current = window.setTimeout(() => setDone(null), 3000)
  }

  return (
    <>
      <p className="t-micro text-gray-500 pb-2">{tr('settings.reset.kept')}</p>
      <div className="flex flex-wrap items-center gap-2">
        {SETTINGS_GROUPS.map((g) => {
          const armed = armedScopeFor(arm, g.id)
          return (
            <button
              key={g.id}
              type="button"
              onClick={() => handleClick('section', g.id)}
              className={`set-btn ${armed === 'section' ? 'text-red-600 dark:text-red-400 font-medium' : ''}`}
            >
              <RotateCcw size={12} />
              {armed === 'section' ? tr('settings.reset.tabArmed', { tab: tr(g.label) }) : tr('settings.reset.tab', { tab: tr(g.label) })}
            </button>
          )
        })}
      </div>
      <div className="flex items-center gap-3 pt-3">
        <button
          type="button"
          onClick={() => handleClick('all', 'general')}
          className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 min-h-[30px] rounded-md border t-control transition-colors ${
            armedScopeFor(arm, 'general') === 'all'
              ? 'bg-red-600 border-red-600 text-white font-medium'
              : 'border-red-600 text-red-600 hover:bg-red-600/10 dark:border-red-400 dark:text-red-400 dark:hover:bg-red-400/10'
          }`}
        >
          <AlertTriangle size={12} />
          {armedScopeFor(arm, 'general') === 'all' ? tr('settings.reset.allArmed') : tr('settings.reset.all')}
        </button>
        {done && (
          <div role="status" className="flex items-center gap-1.5 t-micro text-emerald-600 dark:text-emerald-400">
            <Check size={12} /> {done}
          </div>
        )}
      </div>
    </>
  )
}

/** The search field and, while it holds a word, every setting that fits. */
function SearchBox({ query, onQuery }: { query: string; onQuery: (q: string) => void }) {
  const tr = useT()
  return (
    <div className="relative">
      <Search size={13} aria-hidden className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
      <input
        type="text"
        role="searchbox"
        aria-label={tr('settings.search')}
        placeholder={tr('settings.search')}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.stopPropagation(); onQuery('') } }}
        spellCheck={false}
        className="set-field w-full"
        style={{ height: 34, paddingLeft: 28, paddingRight: 26 }}
      />
      {query && (
        <button type="button" onClick={() => onQuery('')} aria-label={tr('settings.searchClear')} className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-gray-500 hover:text-gray-900 dark:hover:text-gray-100">
          <X size={12} />
        </button>
      )}
    </div>
  )
}

function SearchResults({ query, flags, onOpen }: { query: string; flags: SettingsSectionFlags; onOpen: (hit: SettingsHit) => void }) {
  const tr = useT()
  const hits = searchSettings(query, flags)
  if (hits.length === 0) return <p className="t-body text-gray-500 py-2" role="status">{tr('settings.searchNone', { query: query.trim() })}</p>
  return (
    <ul aria-label={tr('settings.searchResults')} data-testid="settings-search-results">
      {hits.map((h) => (
        <li key={`${h.page}/${h.section}/${h.label}`} className="set-row p-0">
          <button type="button" onClick={() => onOpen(h)} className="w-full text-left py-2 rounded-md group">
            <span className="block t-body text-gray-800 dark:text-gray-200 group-hover:text-gray-950 dark:group-hover:text-white">{h.label}</span>
            {h.snippet && <span className="block t-micro text-gray-500">{h.snippet}</span>}
            <span className="block t-micro text-gray-500">{h.path}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}

/** Mark the row a search result meant, for a moment. */
function markSetting(section: string, label?: string) {
  const root = document.getElementById(sectionAnchorId(section))
  if (!root) return
  const find = () => label
    ? [...root.querySelectorAll<HTMLElement>('.set-row, .set-block')].find((r) => r.textContent?.toLowerCase().includes(label.toLowerCase()))
    : undefined
  const row = find()
  const closed = label && !row ? [...root.querySelectorAll<HTMLElement>('[data-settings-more][aria-expanded="false"]')] : []
  if (closed.length > 0) {
    // The setting is behind a "more" line: whoever picked it wants to see it.
    closed.forEach((b) => b.click())
    window.setTimeout(() => showRow(find() ?? root, root), 60)
    return
  }
  showRow(row ?? root, root)
}

function showRow(target: HTMLElement, root: HTMLElement) {
  target.scrollIntoView({ block: target === root ? 'start' : 'center' })
  target.classList.add('set-hit')
  window.setTimeout(() => target.classList.remove('set-hit'), 1600)
}

export function SettingsPage() {
  const { settings, updateSettings } = useSettingsStore()
  const tr = useT()
  // ENG-2, the expert panel only exists when the openai slot IS the
  // app-managed built-in engine (same gate as the send-path self-heal).
  const builtinManaged = useProviderStore((s) => !!s.providers.openai?.enabled && s.providers.openai?.managed === true)
  const { setView } = useUIStore()
  const cloud = settings.appMode === 'cloud'

  // The conditions under which single sections exist, once: the rail, the
  // search and the JSX below read the same ones.
  const flags: SettingsSectionFlags = {
    gpuPicker: !isMlxImageHost(),
    builtinExpert: builtinManaged,
    comfyui: !isMlxImageHost(),
    agentMode: FEATURE_FLAGS.AGENT_MODE,
    agentWorkflows: FEATURE_FLAGS.AGENT_WORKFLOWS,
    local: !cloud,
    desktop: isTauri(),
  }

  // Where the button that opened this page wanted to land.
  const [wanted, setWanted] = useState<SettingsPageId>(() => useUIStore.getState().settingsFocus?.page ?? storedPage(window.localStorage.getItem(SETTINGS_TAB_KEY)))
  // A page can go away under the user: Cloud mode has no voice calls.
  const page = sectionsFor(wanted, flags).length > 0 ? wanted : (pagesOf(groupOf(wanted), flags)[0] ?? 'appearance')
  const sections = sectionsFor(page, flags)
  const [query, setQuery] = useState('')
  const searching = query.trim().length > 1

  const scrollRef = useRef<HTMLDivElement>(null)
  // C22: a visit in this session comes back to where the page was scrolled.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const top = usePageMemoryStore.getState().settingsScroll
    if (top > 0 && !useUIStore.getState().settingsFocus) el.scrollTop = top
    const save = () => usePageMemoryStore.getState().setSettingsScroll(el.scrollTop)
    el.addEventListener('scroll', save, { passive: true })
    return () => el.removeEventListener('scroll', save)
  }, [])

  const go = (next: SettingsPageId, section?: string, label?: string) => {
    setQuery('')
    setWanted(next)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    if (section) window.setTimeout(() => markSetting(section, label), 60)
  }

  // A link into the settings: the one that opened this page (`wanted` starts
  // on it), and one that comes while the settings are open (the tray).
  useEffect(() => {
    const first = useUIStore.getState().settingsFocus
    if (first?.section) window.setTimeout(() => markSetting(first.section!), 60)
    useUIStore.getState().clearSettingsFocus()
    return useUIStore.subscribe(({ settingsFocus }) => {
      if (!settingsFocus) return
      go(settingsFocus.page, settingsFocus.section)
      useUIStore.getState().clearSettingsFocus()
    })
  }, [])

  useEffect(() => {
    // Level (a): silent on purpose. This only remembers which page was open.
    // If storage is full or blocked, Settings opens on the first page next
    // time, a convenience lost and nothing the user could act on.
    try { window.localStorage.setItem(SETTINGS_TAB_KEY, page) } catch { /* see above */ }
  }, [page])

  // The page the user is on stays in sight in the rail.
  useEffect(() => { document.querySelector(`[data-settings-page="${page}"]`)?.scrollIntoView?.({ block: 'nearest' }) }, [page])

  const back = (
    <button type="button" onClick={() => setView('chat')} className="p-1 -ml-1 rounded hover:bg-gray-200 dark:hover:bg-white/5 text-gray-500 hover:text-gray-900 dark:hover:text-white transition-colors" aria-label={tr('settings.backToChat')}>
      <ArrowLeft size={16} />
    </button>
  )
  const groups = SETTINGS_GROUPS.map((g) => ({ ...g, pages: pagesOf(g.id, flags) })).filter((g) => g.pages.length > 0)

  return (
    <div className="lu-settings h-full flex justify-center">
      <div className="h-full w-full max-w-[968px] flex">
        {/* The rail: every page in one click, nothing folds. It scrolls by
            itself, so the account at its foot stays in sight. */}
        <div className="set-rail w-[248px] shrink-0 flex-col pl-5 pt-4 pb-3">
          <div className="flex items-center gap-1.5 pb-3">
            {back}
            <h1 className="text-[1.15rem] font-semibold leading-tight text-gray-900 dark:text-gray-100">{tr('settings.title')}</h1>
          </div>
          <SearchBox query={query} onQuery={setQuery} />
          <nav aria-label={tr('settings.pages')} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin mt-3 -mr-2 pr-2">
            {groups.map((g) => (
              <div key={g.id} role="group" aria-label={tr(g.label)} className="pb-3">
                <div className="t-micro font-medium text-gray-500 px-2.5 pb-1">{tr(g.label)}</div>
                {g.pages.map((p) => (
                  <button
                    key={p}
                    type="button"
                    data-settings-page={p}
                    onClick={() => go(p)}
                    aria-current={page === p && !searching ? 'page' : undefined}
                    className={`w-full min-h-[32px] px-2.5 py-1 rounded-lg text-left t-body transition-colors ${
                      page === p && !searching
                        ? 'bg-lu-accent-soft text-gray-900 dark:text-white'
                        : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-white/[0.05]'
                    }`}
                  >
                    {tr(PAGE_LABEL_KEYS[p])}
                  </button>
                ))}
              </div>
            ))}
          </nav>
          <div className="pt-2 border-t border-gray-200 dark:border-white/[0.08]">
            <AccountStrip active={page === 'account' && !searching} onOpen={() => go('account')} />
          </div>
        </div>

        <div ref={scrollRef} className="flex-1 min-w-0 overflow-y-auto scrollbar-thin">
          {/* No room for the rail: the same pages in one list. */}
          <div className="set-narrow sticky top-0 z-10 px-5 py-2.5 space-y-2 bg-white dark:bg-[#1e1e1e] border-b border-gray-200 dark:border-white/[0.08]">
            <div className="flex items-center gap-1.5">
              {back}
              <span className="flex-1 t-title text-gray-900 dark:text-gray-100">{tr('settings.title')}</span>
              <AccountLine active={page === 'account'} onOpen={() => go('account')} />
            </div>
            <div className="flex gap-2">
              <select aria-label={tr('settings.pages')} data-testid="settings-page-select" value={page} onChange={(e) => go(e.target.value as SettingsPageId)} className="set-field flex-1" style={{ height: 34 }}>
                <option value="account">{tr('settings.page.account')}</option>
                {groups.map((g) => (
                  <optgroup key={g.id} label={tr(g.label)}>
                    {g.pages.map((p) => <option key={p} value={p}>{tr(PAGE_LABEL_KEYS[p])}</option>)}
                  </optgroup>
                ))}
              </select>
              <div className="flex-1"><SearchBox query={query} onQuery={setQuery} /></div>
            </div>
          </div>

          <div data-testid="settings-page" data-page={page} className="px-9 py-5 pb-12 max-w-[712px] max-[700px]:px-5">
            <h2 className="text-[1.15rem] font-semibold leading-tight text-gray-900 dark:text-gray-100 pb-3">
              {searching ? tr('settings.searchResults') : tr(PAGE_LABEL_KEYS[page])}
            </h2>
            {searching
              ? <SearchResults query={query} flags={flags} onOpen={(h) => go(h.page, h.section, h.label)} />
              : (
                <PageContext.Provider value={{ current: page, single: sections.length === 1 }}>
                  <div><SettingsPages settings={settings} updateSettings={updateSettings} flags={flags} /></div>
                </PageContext.Provider>
              )}
          </div>
        </div>
      </div>
    </div>
  )
}

function SettingsPages({ settings, updateSettings, flags }: {
  settings: Settings
  updateSettings: (patch: Partial<Settings>) => void
  flags: SettingsSectionFlags
}) {
  const tr = useT()
  const cloud = settings.appMode === 'cloud'
  const minutes = (raw: string, fallback: number) => Math.min(480, Math.max(1, parseInt(raw) || fallback))
  return (<>
    <Page id="account">
      <Section title="LU Cloud Account">
        <AccountPanel />
      </Section>
    </Page>

    {/* ── General ── */}
    <Page id="appearance">
      <Section title="Appearance">
        {/* GH #288: the language of the app. Here and nowhere else; each
            language in its own words, so it can be found from either. */}
        <SettingRow label={tr('settings.language')} hint={tr('settings.languageHint')} testId="language-setting">
          <Segmented
            label={tr('settings.language')}
            value={uiLanguage(settings.language)}
            options={UI_LANGUAGES.map((l) => ({ value: l, label: UI_LANGUAGE_NAMES[l], lang: l }))}
            onPick={(language) => updateSettings({ language })}
          />
        </SettingRow>
        <SettingRow label={tr('settings.theme')}>
          <Segmented
            label={tr('settings.theme')}
            value={settings.theme}
            options={[
              { value: 'light', label: <><Sun size={12} /> {tr('settings.light')}</> },
              { value: 'dark', label: <><Moon size={12} /> {tr('settings.dark')}</> },
            ]}
            onPick={(theme) => updateSettings({ theme })}
          />
        </SettingRow>
        <AvatarSetting />
        <InlineToggle
          label={tr('settings.emoji')}
          enabled={settings.emojiAutoReplace}
          onChange={() => updateSettings({ emojiAutoReplace: !settings.emojiAutoReplace })}
        />
        {/* GH #202: what Enter does in the chat box and in an edit. */}
        <SettingRow
          label={tr('settings.enterKey')}
          title={tr('settings.enterKeyTitle')}
          testId="enter-key-setting"
          hint={<span data-testid="enter-key-hint">{composerHint(enterKeyMode(settings.enterKey), isMacOS())}{enterKeyMode(settings.enterKey) === 'newline' ? tr('settings.enterEditResend') : '.'}</span>}
        >
          <Segmented
            label={tr('settings.enterKey')}
            value={enterKeyMode(settings.enterKey)}
            options={[{ value: 'send', label: tr('settings.enterSends') }, { value: 'newline', label: tr('settings.enterNewLine') }]}
            onPick={(enterKey) => updateSettings({ enterKey })}
          />
        </SettingRow>
      </Section>
    </Page>

    <Page id="chat">
      <Section title="Answers">
        <SliderControl label={tr('settings.temperature')} help={{ text: TEMPERATURE_HELP, label: TEMPERATURE_HELP_LABEL }} value={settings.temperature} min={0} max={TEMPERATURE_MAX} step={0.1} onChange={(v) => updateSettings({ temperature: v })} />
        {/* A33: every chat that never moved its own slider follows this
            one, so a high value here turns all of them into noise. */}
        <HighTemperatureWarning
          temperature={settings.temperature}
          onReset={() => updateSettings({ temperature: DEFAULT_SETTINGS.temperature })}
        />
        <SliderControl label="Top P" value={settings.topP} min={0} max={1} step={0.05} onChange={(v) => updateSettings({ topP: v })} />
        <SliderControl label="Top K" value={settings.topK} min={1} max={100} step={1} onChange={(v) => updateSettings({ topK: v })} />
        <SettingRow label={tr('settings.maxTokens')} hint={tr('settings.maxTokensNote')}>
          <BoundedNumberInput
            ariaLabel={tr('settings.maxTokens')}
            value={settings.maxTokens}
            max={MAX_TOKENS_MAX}
            onCommit={(v) => updateSettings({ maxTokens: v })}
          />
        </SettingRow>
        {/* Think budget (D12). 0 is auto, the request every backend got
            before. The composer's sampling popup shows the same number next
            to the Think button and says whether the backend takes it. */}
        <SettingRow label={tr('settings.thinkBudget')} title={tr('settings.thinkBudgetTitle')} hint={tr('settings.thinkBudgetNote')}>
          <input
            aria-label={tr('settings.thinkBudget')}
            type="number"
            value={normalizeThinkBudget(settings.thinkingBudget)}
            onChange={(e) => updateSettings({ thinkingBudget: normalizeThinkBudget(parseInt(e.target.value) || 0) })}
            min={0}
            step={THINK_BUDGET_STEP}
            placeholder="0"
            className="set-field w-24 text-right"
          />
        </SettingRow>
        {/* Issue 177: the wait for the first byte of a local chat answer. */}
        {!cloud && <ChatReplyTimeoutSettings />}
      </Section>
      <Section title="Long chats">
        {/* Bug AA v2.5.0, Ollama num_ctx override. 0 = the provider default,
            which silently clips RAG and long chats. */}
        <SettingRow label={tr('settings.contextWindow')} title={tr('settings.contextWindowTitle')} hint={tr('settings.contextWindowNote')}>
          <BoundedNumberInput
            ariaLabel={tr('settings.contextWindow')}
            value={settings.contextWindowOverride ?? 0}
            max={CONTEXT_WINDOW_MAX}
            onCommit={(v) => updateSettings({ contextWindowOverride: v })}
          />
        </SettingRow>
        {/* Auto-compact (2.6.8, on by default since 3.0.7). The threshold is
            shown as a percentage and stored as a fraction, because it is
            compared against a ratio (compact-trigger.ts). */}
        <InlineToggle
          label={tr('settings.autoCompact')}
          enabled={settings.autoCompact !== false}
          onChange={() => updateSettings({ autoCompact: settings.autoCompact === false })}
          hint={tr('settings.autoCompactNote')}
        />
        <SettingRow
          label={tr('settings.compactAt')}
          title={tr('settings.compactAtTitle')}
          hint={<>{tr('settings.compactNote')} <span className="font-mono">/compact</span>.</>}
        >
          <CompactThresholdInput />
          <span className="t-mono text-gray-500">%</span>
        </SettingRow>
        <ChatRecallToggle />
        {/* GH #171: how much of an attached text file one message may
            carry. 0 is "what the model's context allows". */}
        <SettingRow label={tr('settings.attachedFileLimit')} title={tr('settings.attachedFileLimitTitle')} hint={tr('settings.attachedFileNote')}>
          <input
            aria-label={tr('settings.attachedFileLimit')}
            type="number"
            value={settings.attachmentTokenLimit ?? 0}
            onChange={(e) => updateSettings({ attachmentTokenLimit: Math.max(0, parseInt(e.target.value) || 0) })}
            min={0}
            step={1024}
            placeholder="0"
            className="set-field w-24 text-right"
          />
        </SettingRow>
      </Section>
    </Page>

    <Page id="privacy">
      {/* The same setting as in the web app, over the same route. */}
      <Section title="Content policy">
        <ContentPolicySettings />
      </Section>
      <Section title="Privacy">
        {/* Local-mode discovery layer (2.5.8): the locked Create tabs and the
            hosted-model rows. The teaser sheet's "Don't show Cloud features in
            Local mode" link flips this off; this is the way back on. */}
        <InlineToggle
          label="Show Cloud features in Local mode"
          hint="Cloud previews on Create tools and model lists, plus Try cloud tags on the tools that run both ways. Never blocks a local flow."
          enabled={settings.cloudTeasersEnabled}
          onChange={() => updateSettings({ cloudTeasersEnabled: !settings.cloudTeasersEnabled })}
        />
            {cloud ? (
          /* Cloud mode: the 100%-local pledge doesn't hold, say so
             honestly, mirroring the Speech section's cloud copy. */
          <div className="space-y-3 pt-3 t-micro text-gray-600 dark:text-gray-400 max-w-[68ch]">
            <div className="flex items-start gap-2">
              <Lock size={12} className="mt-0.5 shrink-0 text-sky-500" />
              <div>
                <p className="text-gray-700 dark:text-gray-300 font-medium mb-0.5">Cloud mode is active.</p>
                <p>Chat, Create renders and voice run on lu-labs.ai against your LU account and are metered against your credits; generated media and job records are stored with your account. Switch to Local in the header to run everything on your machine. What local mode still sends is listed here once you are there.</p>
              </div>
            </div>
            <div className="flex items-start gap-2 pt-1.5">
              <Shield size={12} className="mt-0.5 shrink-0 text-emerald-500" />
              <div>
                <p className="text-gray-700 dark:text-gray-300 font-medium mb-0.5">Local mode runs on your machine.</p>
                <p>In local mode chat, agent runs, and image &amp; video generation all execute on your machine. LU has no analytics kit and sends no crash reports. In both modes it checks GitHub Releases for updates and counts each press of the Cloud switch. Your local data lives in <DataFolderWhere />.</p>
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-3 pt-3 t-micro text-gray-600 dark:text-gray-400 max-w-[68ch]">
            <div className="flex items-start gap-2">
              <Lock size={12} className="mt-0.5 shrink-0 text-emerald-500" />
              <div>
                <p className="text-gray-700 dark:text-gray-300 font-medium mb-0.5">Local by default.</p>
                <p>Chat, agent runs, image &amp; video generation all execute on your machine. LU has no analytics kit and sends no crash reports.</p>
                <p className="mt-1">On its own LU uses the network for two things. It asks GitHub Releases for a new version a few seconds after start and at most every six hours after that; a new version is downloaded in the background unless you switch that off under Updates, and installing always needs your click. And it counts each press of the Cloud switch with LU Labs: which way it was pressed, platform and app version, no identifier. A click on a way into LU Cloud counts the same way (a model, a plan, a pack, the sign in, or hiding the Cloud features), never which model.</p>
                <p className="mt-1">While you are signed in to LU Cloud, the app also checks your account at lu-labs.ai every five minutes, and a press of the Cloud switch is counted for your account as well.</p>
                <p className="mt-1">Everything else that goes online you start yourself: model and engine downloads, cloud providers you set up with your own API keys, web search in agent runs, and Remote Access.</p>
              </div>
            </div>
            <div className="flex items-start gap-2 pt-1.5">
              <Shield size={12} className="mt-0.5 shrink-0 text-emerald-500" />
              <div>
                <p className="text-gray-700 dark:text-gray-300 font-medium mb-0.5">You own your data.</p>
                <p>Conversations, memories, and generated media live in <DataFolderWhere />. <DataFolderAfterword /></p>
              </div>
            </div>
          </div>
        )}
      </Section>
    </Page>

    <Page id="backup">
      <Section title="Chat Backup">
        <ChatBackupSettings />
      </Section>
      {/* Feature CC v2.5.0: ChatGPT / Claude / Gemini export JSON (or .zip);
          since 3.0.8 (D26) every picked conversation becomes its own chat, the
          old RAG-document path stays as the second button. */}
      <Section title="Import from other chatbots">
        <ChatbotImporter />
      </Section>
    </Page>

    <Page id="help">
      <UpdateSection />
      <Section title="Troubleshoot">
        <TroubleshootSection />
      </Section>
      <Section title="Setup and handbook">
        <SettingRow label={tr('settings.onboardingRerun')} hint={<>{tr('settings.onboardingRerunText')}<HowtoRow topic="beginners" /></>}>
          <button type="button" onClick={() => { void rerunOnboarding() }} className="set-btn">{tr('settings.onboardingRerun')}</button>
        </SettingRow>
        {/* W70 (3.1.4): the handbook, for everyone who wants the whole picture. */}
        <SettingRow label={tr('settings.handbook')} hint={tr('settings.handbookText')}>
          <button type="button" onClick={() => { void openExternal(handbookUrl(HANDBOOK_START)) }} className="set-btn">{tr('settings.handbookOpen')}</button>
        </SettingRow>
      </Section>
      <Section title="Reset">
        <ResetSection />
      </Section>
    </Page>

    {/* ── Models ── */}
    <Page id="providers">
      <Section title="Providers">
        <ProviderSettings />
      </Section>
    </Page>

    <Page id="storage">
      <Section title="Storage">
        <HowtoRow topic="storage" />
        <HowtoRow topic="gguf-file" />
        {/* Discord "Storage Management": one folder for the models, the
            gallery and the runtime, and a safe move of what is there. The
            rows below place each part on its own. Desktop only. */}
        {isTauri() && <StorageFolderSetting />}
        {isTauri() && <SettingsSubhead>Each part on its own</SettingsSubhead>}
        <HfDownloadPathSetting />
        <DownloadLimitSetting />
        <LmStudioFolderSetting />
        {/* Discord D2: the voice engine and LU's own Python can live on
            another drive. Desktop only, the browser build has neither. */}
        {isTauri() && <RuntimeFolderSetting />}
        <ImportLocalModels />
      </Section>
    </Page>

    <Page id="keys">
      {/* A14 review 8: a credential and a folder do not belong in one list, a
          tester saved a path as his API key. Every key says where it goes. */}
      <Section title="Hugging Face token">
        <HfTokenSetting />
      </Section>
      <Section title="CivitAI API key">
        <CivitaiApiKeySetting />
      </Section>
      {/* Keys are minted and revoked on lu-labs.ai only; the desktop app
          never sees the plaintext, so this section just points there. */}
      <Section title="Cloud API Keys">
        <SettingRow
          label="LU Cloud API key"
          hint={<>
            Use the chat models of your plan from Aider, LibreChat or any OpenAI-compatible tool.
            Base URL <code className="font-mono select-text text-gray-700 dark:text-gray-300">{CLOUD_BASE}/api/inference/v1</code>, your key as the API key.
            A key spends plan tokens only; it can never read or change the account.
          </>}
        >
          <button type="button" onClick={() => void openExternal(cloudLink('/account', 'settings'))} className="set-btn">
            <KeyRound size={12} /> Generate API key on lu-labs.ai
          </button>
        </SettingRow>
      </Section>
    </Page>

    <Page id="engine">
      {/* Bug BB v2.5.0, a user GPU picker (detect_gpus: nvidia-smi, rocm-smi,
          lspci/wmic). Not on macOS: every knob in there forwards
          CUDA_VISIBLE_DEVICES / HIP_* / ONEAPI_*, none of which exist on
          Metal. The Mac gets a plain readout: chip, shared memory, Metal. */}
      {flags.gpuPicker ? (
        <Section title="Hardware (GPU picker)">
          <HardwareSettings />
        </Section>
      ) : (
        <Section title="Hardware">
          <AppleHardwareInfo />
        </Section>
      )}
      {/* GH #235: for every local backend, so not under the LU Engine. */}
      <Section title="Unused models">
        {isTauri() && flags.builtinExpert && <LoadAtStartSetting />}
        <IdleUnloadSetting />
      </Section>
      {flags.builtinExpert && (
        <Section title="LU Engine (expert)">
          <BuiltinEngineSettings />
        </Section>
      )}
    </Page>

    <Page id="media">
      {cloud && (
        <p className="t-micro text-gray-500 pb-4">
          Local mode only. Cloud renders run on lu-labs.ai and never use {flags.comfyui ? 'ComfyUI' : 'these models'}.
        </p>
      )}
      {/* Cloud renders use server-side limits. On a Mac the image limit is
          also the one the MLX image engine goes by (C71); video there has
          its own, so its row stays ComfyUI-only. */}
      {flags.local && (
        <Section title="Rendering">
          {/* 3.0.8 (A2): a long picture or video from the chat goes on in the
              background and the chat stays usable (lib/background-tools.ts). */}
          <InlineToggle
            label="Keep chatting while it renders"
            enabled={settings.backgroundMediaTools !== false}
            onChange={() => updateSettings({ backgroundMediaTools: settings.backgroundMediaTools === false })}
            hint="A picture or video that takes longer than a few seconds goes on in the background. You can write on, and it appears in the message that started it when it is done. Off: the chat waits for every render."
          />
          <SettingRow
            label="Image timeout (min)"
            hint={flags.comfyui
              ? 'Minutes a ComfyUI generation may go without any progress before LU stops it. Raise these if you run on iGPU or CPU only, because a single step of a 1024px image on integrated graphics can take many minutes.'
              : 'Minutes an image may go without any progress before LU stops it. Loading a model always gets at least 15 minutes. Raise this for large models with many steps, where a single step can take minutes.'}
          >
            <input
              aria-label="Image timeout (min)"
              type="number"
              value={settings.imageGenTimeoutMinutes ?? 20}
              onChange={(e) => updateSettings({ imageGenTimeoutMinutes: minutes(e.target.value, 20) })}
              min={1}
              max={480}
              placeholder="20"
              className="set-field w-24 text-right"
            />
          </SettingRow>
          {flags.comfyui && (
            <SettingRow label="Video timeout (min)">
              <input
                aria-label="Video timeout (min)"
                type="number"
                value={settings.videoGenTimeoutMinutes ?? 60}
                onChange={(e) => updateSettings({ videoGenTimeoutMinutes: minutes(e.target.value, 60) })}
                min={1}
                max={480}
                placeholder="60"
                className="set-field w-24 text-right"
              />
            </SettingRow>
          )}
        </Section>
      )}
      {/* ComfyUI never runs on the Mac (MLX-only local media). The Mac gets
          the MLX installer in its place; without it a fresh Mac has no way to
          set up local image and video at all (MAC-3). */}
      {flags.comfyui ? (
        <>
          <Section title="ComfyUI (Image & Video)">
            <ComfyUISettings />
            <GalleryRestoreSkipSetting />
          </Section>
          {/* GitHub wish #14: the packs in ComfyUI/custom_nodes. */}
          <Section title="ComfyUI node packs">
            <CustomNodesSettings />
          </Section>
        </>
      ) : (
        <Section title="Local Media (Apple MLX)">
          <MlxMediaSettings />
        </Section>
      )}
    </Page>

    {/* ── Agent ── */}
    {flags.agentMode && (<>
      <Page id="permissions">
        <Section title="Before a tool runs">
          <PermissionSettings />
        </Section>
        {flags.desktop && <Section title="Commands">
          {/* 314: the OS sandbox. 3.1.7: also the one switch that keeps the
              agent in its folder (lib/agent-reach.ts); off, it works on the
              whole computer and the approvals decide. */}
          <AgentSandboxSetting />
          {/* 314: approvals for the agent's commands, held in Rust. */}
          <AgentApprovalSetting />
        </Section>}
        <Section title="Allowed commands">
          <CommandRulesSettings />
        </Section>
      </Page>

      <Page id="limits">
        <Section title="Agent runs">
          {/* C44 (Discord 05.11.2026): the loop guard can be switched off
              completely. On by default (owner, 05.11.). */}
          <InlineToggle
            label="Loop guard"
            enabled={settings.agentLoopGuard !== false}
            onChange={() => updateSettings({ agentLoopGuard: settings.agentLoopGuard === false })}
            hint={<>Stops an agent run that keeps repeating the same steps (&quot;Loop guard halted the run&quot;). Off: the run goes on until its step limit or until you press Stop.</>}
          />
          {/* The two caps a halted run names (api/agents/budget.ts). */}
          <SettingRow label="Agent tool call limit" hint="Most tool calls per message. 0 is no limit.">
            <BoundedNumberInput
              ariaLabel="Agent tool call limit"
              value={settings.agentMaxToolCalls ?? DEFAULT_SETTINGS.agentMaxToolCalls}
              max={AGENT_LIMIT_MAX}
              onCommit={(v) => updateSettings({ agentMaxToolCalls: v })}
            />
          </SettingRow>
          <SettingRow label="Agent step limit" hint="Most steps per message. 0 is no limit.">
            <BoundedNumberInput
              ariaLabel="Agent step limit"
              value={settings.agentMaxIterations ?? DEFAULT_SETTINGS.agentMaxIterations}
              max={AGENT_LIMIT_MAX}
              onCommit={(v) => updateSettings({ agentMaxIterations: v })}
            />
          </SettingRow>
          <CreditLimitSettings />
          <RunTokenLimitSettings />
        </Section>
        <Section title="Sub-agents">
          {/* A sub-agent runs without anyone watching. So these numbers are
              small, and 0 means "the default" here, not "unlimited": nobody
              should set an unattended loop to unlimited by accident. */}
          <p className="t-micro text-gray-500 pb-1">
            0 = use the defaults (10 calls, 5 steps), at most 1,000 each. A sub-agent runs unattended, so these stay deliberately tight, raise them only for a task you know is long.
          </p>
          <SettingRow label="Sub-agent tool calls" title="How many tool calls one delegated sub-agent may make.">
            <BoundedNumberInput
              ariaLabel="Sub-agent tool calls"
              value={settings.subAgentMaxToolCalls ?? 0}
              max={SUB_AGENT_LIMIT_MAX}
              placeholder="10"
              onCommit={(v) => updateSettings({ subAgentMaxToolCalls: v })}
            />
          </SettingRow>
          <SettingRow label="Sub-agent steps" title="How many think-act rounds one delegated sub-agent may run.">
            <BoundedNumberInput
              ariaLabel="Sub-agent steps"
              value={settings.subAgentMaxIterations ?? 0}
              max={SUB_AGENT_LIMIT_MAX}
              placeholder="5"
              onCommit={(v) => updateSettings({ subAgentMaxIterations: v })}
            />
          </SettingRow>
        </Section>
      </Page>

      <Page id="computer">
        <Section title="Computer control">
          <ComputerControlSettings />
        </Section>
      </Page>
    </>)}

    <Page id="tools">
      {flags.agentMode && (<>
        <Section title="Skills">
          <SkillsSettings />
        </Section>
        <Section title="MCP Servers">
          <MCPServerSettings />
        </Section>
      </>)}
      {flags.agentWorkflows && (
        <Section title="Agent Workflows">
          <WorkflowSection />
        </Section>
      )}
      {flags.agentMode && (
        <Section title="Tool list">
          {/* C59 A2: the compact profile for local models, on by default. */}
          <InlineToggle
            label="Short tool list for local models"
            enabled={settings.agentCompactAuto !== false}
            onChange={() => updateSettings({ agentCompactAuto: settings.agentCompactAuto === false })}
            hint="A local model up to about 35B sees the core tools with short descriptions and finds every other tool with tool_search. Small model mode still wins."
          />
        </Section>
      )}
    </Page>

    {flags.agentMode && (
      <Page id="search">
        <Section title="Web search">
          <WebSearchSettings />
        </Section>
      </Page>
    )}

    <Page id="memory">
      <Section title="Memory">
        <MemorySettings />
      </Section>
      <Section title="Personas">
        <HowtoRow topic="persona-sampling" />
        <PersonaPanel />
      </Section>
    </Page>

    {flags.agentMode && (<>
      <Page id="coding">
        <Section title="Coding Agent">
          <CodexAgentSettings />
        </Section>
      </Page>

      <Page id="activity">
        <Section title="Agent mode">
          {/* 3.1.2 (A39, GitHub #257): the clock line of agent runs. */}
          <InlineToggle
            label="Share date and time with the model"
            enabled={settings.shareClockWithModel !== false}
            onChange={() => updateSettings({ shareClockWithModel: settings.shareClockWithModel === false })}
            hint="The model is told the date and time in Agent mode, and in a chat when a message uses web search or another tool. Off: no date or time goes to the model, useful for stories and roleplay."
          />
          <SettingRow label="Agent tutorial" hint="Shows the introduction again the next time you switch Agent mode on.">
            <button type="button" onClick={() => useAgentModeStore.getState().resetTutorial()} className="set-btn">Reset tutorial</button>
          </SettingRow>
        </Section>
        {flags.desktop && (
          <Section title="Watchers">
            {/* Scheduled turns: only the notification of the system. */}
            <WatcherSettings />
          </Section>
        )}
        <Section title="Changes by the agent">
          {/* C60 (3.1.0): what the agent asked to change in LU, the answer, Undo. */}
          <AgentChangeLog />
        </Section>
      </Page>
    </>)}

    {/* ── Voice ── */}
    <Page id="dictation">
      <Section title="Microphone and dictation">
        <HowtoRow topic="dictation" />
        <DictationSettings />
      </Section>
    </Page>
    <Page id="read-aloud">
      <Section title="Read aloud">
        <ReadAloudSettings />
      </Section>
    </Page>
    {flags.local && (
      <Page id="voice-calls">
        <Section title="Voice calls">
          <VoiceCallSettings />
        </Section>
      </Page>
    )}

    {/* ── Remote ── */}
    <Page id="remote">
      <Section title="Remote Access">
        <RemoteAccessSettings />
        {/* §16, the step-by-step docs. */}
        <MoreSettings label="how it works"><RemoteAccessDocs /></MoreSettings>
      </Section>
    </Page>
    <Page id="local-api">
      <Section title="Local API">
        <LocalApiSettings />
      </Section>
    </Page>
  </>)
}

/** Web search: which service is asked first, and the keys for the paid ones. */
function WebSearchSettings() {
  const { settings, updateSettings } = useSettingsStore()
  const provider = normalizeSearchProvider(settings.searchProvider)
  const agentProblem = userAgentProblem(settings.searchUserAgent)
  return (<>
    <SettingRow
      label="Web search asks first"
      htmlFor="search-provider"
      hint={<span data-testid="search-provider-hint">
        {SEARCH_PROVIDERS.find((p) => p.id === provider)?.hint}
        {' '}Searches run on this computer, also for LU Cloud chats. Keys stay on this computer.
      </span>}
    >
      <select id="search-provider" data-testid="search-provider" value={provider} onChange={(e) => updateSettings({ searchProvider: normalizeSearchProvider(e.target.value) })} className="set-field">
        {SEARCH_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
      </select>
    </SettingRow>
    <InlineToggle
      testId="web-strict-urls"
      label="Ask before unknown web addresses"
      enabled={settings.webStrictUrls !== false}
      onChange={() => updateSettings({ webStrictUrls: settings.webStrictUrls === false })}
      hint="An address the model made up can carry chat text out. On: web tools open addresses you wrote or that came from web results; anything else asks first."
    />
    <SettingRow label="Brave Search API Key" htmlFor="search-brave-key" hint="$5 free credit each month (about 1000 searches). Get key at brave.com/search/api">
      <input id="search-brave-key" type="password" value={settings.braveApiKey} onChange={(e) => updateSettings({ braveApiKey: e.target.value })} placeholder="BSA-..." autoComplete="off" className="set-field w-[230px]" />
    </SettingRow>
    <SettingRow label="Tavily API Key" htmlFor="search-tavily-key" hint="AI-optimized search. Free tier: 1000 queries/month. Get key at tavily.com">
      <input id="search-tavily-key" type="password" value={settings.tavilyApiKey} onChange={(e) => updateSettings({ tavilyApiKey: e.target.value })} placeholder="tvly-..." autoComplete="off" className="set-field w-[230px]" />
    </SettingRow>
    <SettingRow label="Exa API Key (optional)" htmlFor="search-exa-key" hint="Exa works without a key. Your own key lifts its rate limit. Get one at exa.ai">
      <input id="search-exa-key" type="password" value={settings.exaApiKey ?? ''} onChange={(e) => updateSettings({ exaApiKey: e.target.value })} placeholder="Empty = free without a key" autoComplete="off" className="set-field w-[230px]" />
    </SettingRow>
    {/* D16 (3.0.7): the User-Agent of the free tiers and of web_fetch. Empty
        keeps the one each of them always sent; a value the backend cannot send
        falls back the same way, and the line says so (search-user-agent.ts). */}
    <SettingRow
      label="User-Agent"
      htmlFor="search-user-agent"
      hint={agentProblem
        ? <span className={HINWEIS_TEXT.fehler} data-testid="search-user-agent-problem">{agentProblem}</span>
        : 'Sent by the free search tiers and when the agent reads a page. Leave empty for the default.'}
    >
      <input id="search-user-agent" type="text" value={settings.searchUserAgent ?? ''} onChange={(e) => updateSettings({ searchUserAgent: e.target.value })} placeholder="Default" spellCheck={false} autoComplete="off" className="set-field w-[230px]" />
    </SettingRow>
  </>)
}

// ── Update Section ──────────────────────────────────────────────

/** Der Satz "You are on the latest version." sagt nichts darueber, WANN
 *  jemand nachgesehen hat. T13b hat am 12.09.2026 gemessen, wie weit das
 *  auseinanderfallen kann: beim ersten Messlauf war die Aussage beim Oeffnen
 *  rund eine Stunde und zwei Programmstarts alt und sah aus wie frisch. Diese
 *  Zeile setzt das Datum daneben, in der Kurzform aus `src/lib/time-ago.ts`,
 *  die im Haus schon fuer die Chatliste und das Agentenprotokoll laeuft. */
export function lastCheckedText(ts: number, now: number = Date.now()): string {
  const t = timeAgo(ts, now)
  return t === 'now' ? 'Last checked just now' : `Last checked ${t} ago`
}

export function UpdateSection() {
  const { currentVersion, latestVersion, updateAvailable, releaseNotes, dismissed, isChecking, lastChecked, lastCheckFailed, noBuildForPlatform, autoDownload, downloadStatus, downloadProgress, downloadedBytes, totalBytes, errorMessage, progressNote, checkForUpdate, downloadUpdate, installAndRestart, clearDismiss, setAutoDownload, openReleasePage } = useUpdateStore()
  // Defensive: only treat the persisted `latestVersion` as actually newer if a
  // semver compare confirms it. Otherwise the binary was updated out-of-band
  // and the persisted value is stale (e.g. localStorage still says 2.3.8 while
  // the binary is now 2.4.1). In that case both `updateAvailable` and the
  // "Latest Version" row should hide so we don't display a confusing inversion.
  const latestIsActuallyNewer = !!(latestVersion && isNewerVersion(latestVersion, currentVersion))
  const displayLatestVersion = latestIsActuallyNewer ? latestVersion : null
  const showUpdate = updateAvailable && latestIsActuallyNewer
  const reopenReleaseNotes = useReleaseNotesStore((s) => s.reopen)

  return (
    <Section title="Updates">
      <div>
        {/* Current version */}
        <div className="set-row">
          <span className="t-body text-gray-700 dark:text-gray-300">Current Version</span>
          <span className="flex items-center gap-2">
            {/* The sheet shows once after an update; this brings it back. */}
            {releaseNoteFor(currentVersion) && (
              <button onClick={reopenReleaseNotes} className="t-micro text-lu-accent hover:text-lu-accent-hover transition-colors">
                What's new
              </button>
            )}
            <span className="t-micro text-gray-700 dark:text-gray-300 font-mono">v{currentVersion}</span>
          </span>
        </div>

        {/* Latest version, only show if it's actually newer than current */}
        {displayLatestVersion && (
          <div className="set-row">
            <span className="t-body text-gray-700 dark:text-gray-300">Latest Version</span>
            <span className={`t-micro font-mono ${showUpdate ? 'text-emerald-400' : 'text-gray-300'}`}>
              v{displayLatestVersion}
            </span>
          </div>
        )}

        <div className="set-block flex items-start justify-between gap-5">
          <div className="min-w-0 flex-1">
        {/* Status. Same pipeline as the header badge: in-app download, then a
            click to restart. openReleasePage survives only as the dev-mode
            fallback, there is no updater outside Tauri. */}
        {showUpdate ? (
          <div>
            <div className="flex items-center gap-2 mb-2">
              <ArrowUpCircle size={14} className="text-emerald-600 dark:text-emerald-400" />
              <span className="t-micro font-medium text-emerald-400">Update available!</span>
            </div>
            {releaseNotes && downloadStatus !== 'downloading' && downloadStatus !== 'downloaded' && (
              <p className="t-micro text-gray-500 leading-relaxed mb-2.5 line-clamp-4 whitespace-pre-line">{releaseNotes}</p>
            )}

            {(downloadStatus === 'downloading' || downloadStatus === 'downloaded') && (
              <div className="mb-2.5">
                <div className="w-full h-1 rounded-full bg-white/[0.06] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${downloadStatus === 'downloaded' ? 'bg-emerald-500' : 'bg-blue-500'}`}
                    style={{ width: `${downloadProgress}%` }}
                  />
                </div>
                <div className="flex items-center justify-between mt-1">
                  <span className="t-micro text-gray-500">
                    {/* On the lane where LU installs itself the short steps
                        after the download report a word instead of a
                        percentage they do not have. */}
                    {progressNote ?? (downloadStatus === 'downloaded' ? 'Download complete' : `${downloadProgress}%`)}
                  </span>
                  {totalBytes > 0 && (
                    <span className="t-micro text-gray-500">
                      {formatBytes(downloadedBytes)} / {formatBytes(totalBytes)}
                    </span>
                  )}
                </div>
              </div>
            )}

            {downloadStatus === 'error' && errorMessage && (
              <p className="t-micro text-red-400/80 leading-relaxed mb-2.5">{errorMessage}</p>
            )}


            <div className="flex gap-2">
              {!isTauri() ? (
                <button
                  onClick={openReleasePage}
                  className="set-btn"
                >
                  <Download size={11} /> View Release
                </button>
              ) : downloadStatus === 'idle' ? (
                <button
                  onClick={() => { void downloadUpdate() }}
                  className="set-btn"
                >
                  <Download size={11} /> Download Update
                </button>
              ) : downloadStatus === 'downloading' ? (
                <span className="flex items-center gap-1.5 px-3 py-1.5 t-micro text-blue-400/80">
                  <Loader2 size={11} className="animate-spin" /> Downloading...
                </span>
              ) : downloadStatus === 'downloaded' ? (
                <button
                  onClick={() => { void installAndRestart() }}
                  className="set-btn"
                >
                  <RefreshCw size={11} /> Restart Now
                </button>
              ) : downloadStatus === 'installing' ? (
                <span className="flex items-center gap-1.5 px-3 py-1.5 t-micro text-emerald-400/80">
                  <Loader2 size={11} className="animate-spin" /> Installing...
                </span>
              ) : (
                <button
                  onClick={() => { void downloadUpdate() }}
                  className="set-btn text-red-600 dark:text-red-400"
                >
                  <RotateCcw size={11} /> Retry
                </button>
              )}
              {dismissed === displayLatestVersion && (
                <button
                  onClick={clearDismiss}
                  className="px-3 py-1.5 rounded-md t-micro text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 hover:bg-white/[0.04] transition-colors"
                >
                  Show Badge Again
                </button>
              )}
            </div>
          </div>
        ) : noBuildForPlatform ? (
          /* The server answered and the release has no Mac build in it (yet).
             That is neither a failed check nor "you are on the latest
             version", so it gets its own quiet line and no tick. */
          <div className="flex items-center gap-2 t-micro text-gray-500" data-testid="update-no-build">
            No update for this Mac yet.
          </div>
        ) : lastCheckFailed ? (
          /* R2-12: hier stand der gruene Haken auch dann, wenn die Pruefung gar
             nicht durchgekommen war. Eine ruhige Zeile sagt, was wirklich
             passiert ist, ohne aus einem Netzfehler einen Alarm zu machen. */
          <div className="flex items-center gap-2 t-micro text-gray-500" data-testid="update-check-failed">
            Could not check for updates. Check your connection and try again.
          </div>
        ) : lastChecked ? (
          <div className="space-y-0.5" data-testid="update-latest">
            <div className="flex items-center gap-2 t-micro text-gray-500">
              <Check size={12} className="text-emerald-500" />
              You are on the latest version.
            </div>
            <div className="pl-5 t-micro text-gray-500" data-testid="update-last-checked">
              {lastCheckedText(lastChecked)}
            </div>
          </div>
        ) : (
          /* Noch keine Pruefung ist durchgekommen. R2-12 hat den Haken vom
             FEHLGESCHLAGENEN Versuch getrennt; hier fehlt der Versuch ganz.
             Der Haken stand trotzdem da: beim Anlauf, bis die erste Pruefung
             fuenf Sekunden spaeter zurueck ist, und nach jedem Neustart, weil
             `onRehydrateStorage` den Zeitpunkt der letzten Pruefung wegwirft,
             sobald die gespeicherte Version nicht neuer ist als die laufende.
             T13 hat am 12.09.2026 auf der Box gemessen, was daran teuer ist:
             der Satz stand vor UND nach dem Druck auf Check for updates
             zeichengleich da, also sagt er dem Nutzer nichts darueber, ob
             ueberhaupt jemand nachgesehen hat. Eine Zusage ohne Messung ist
             hier dasselbe wie eine falsche. */
          <div className="flex items-center gap-2 t-micro text-gray-500" data-testid="update-not-checked">
            Not checked yet.
          </div>
        )}

          </div>
          {/* Manual check */}
          <button type="button" onClick={() => { void checkForUpdate(true) }} disabled={isChecking} className="set-btn">
            {isChecking ? 'Checking...' : 'Check for updates'}
          </button>
        </div>

        {/* Auto-download. Downloads only, installing always stays a click, so
            the app never restarts under the user's hands. */}
        <InlineToggle
          label="Download updates automatically"
          hint="Fetches the update in the background so installing is one click. Never restarts on its own."
          enabled={autoDownload}
          onChange={() => setAutoDownload(!autoDownload)}
        />
      </div>
    </Section>
  )
}

// ── B7 Troubleshoot section, one-shot diagnostic probe ───────

// Exported so a test can render the real component instead of parsing its
// source text (review 2026-09-18: a source-text test breaks on an unrelated
// rename even when the rendered behaviour is unchanged).
export interface BackendProbe {
  // 'timeout': the connection went through but nothing answered within the
  // probe window, a cold-starting or busy server, not a dead one (R8/T5,
  // 2026-09-18). Rust's probe_http now tells these apart instead of folding
  // a slow-but-alive backend into the same "not running" verdict as one that
  // was never started.
  status: 'ok' | 'unreachable' | 'timeout' | 'not_installed' | 'error'
  detail: string
  endpoint: string
}

interface SystemHealthReport {
  version: string
  host: {
    os: string
    os_version: string
    arch: string
    cpu_count: number
    ram_gb: number
    disk_free_gb: number
    // §17: VRAM of the biggest NVIDIA GPU. null on non-NVIDIA boxes / when
    // the nvidia-smi probe fails, rendered as ", ".
    vram_total_gb: number | null
    vram_free_gb: number | null
  }
  ollama: BackendProbe
  comfyui: BackendProbe
  lm_studio: BackendProbe
}

// Exported for D1's regression test (3.0.1) and so a test can render the
// real component instead of parsing its source text: SettingsPage.tsx is
// hook/store-heavy with no render harness of its own, so the small,
// self-contained pieces that carry real decisions get tested directly
// instead of through the whole page, the same pattern ModelSelector.tsx uses
// for its LM Studio helpers.
export function ProbeBadge({ probe, switchedOff }: { probe: BackendProbe; switchedOff?: boolean }) {
  // "Not running" und "Not installed" sind beide nur ein Nein und tragen
  // deshalb dasselbe Grau; der Unterschied steht im Wort, nicht in der Farbe.
  // Das Gelb, das "Not running" frueher trug, hat einen ausgeschalteten
  // Dienst zu einem halben Fehler gemacht.
  const RUHIG = 'bg-gray-500/15 text-gray-500 border-gray-500/30'
  const colors: Record<BackendProbe['status'], string> = {
    ok: 'bg-emerald-500/15 text-emerald-500 border-emerald-500/30',
    unreachable: RUHIG,
    // Same calm gray as unreachable/not_installed, not a third "in-between"
    // tone (lib/hinweis.ts HARTE REGEL, 04.09.2026: exactly two tones exist,
    // ruhig and fehler -- a timeout is neither an error nor urgent, so it
    // gets ruhig too; the label below is what carries the distinction).
    timeout: RUHIG,
    not_installed: RUHIG,
    error: 'bg-red-500/15 text-red-500 border-red-500/30',
  }
  const labels: Record<BackendProbe['status'], string> = {
    ok: 'Reachable',
    unreachable: 'Not running',
    // Was folded into "Not running" before, which told the owner of a live
    // but cold-starting/busy backend to go restart something that was fine
    // (review T5, 2026-09-18: the umgekehrte T5-Fehler).
    timeout: 'Reachable, slow to answer',
    not_installed: 'Not installed',
    error: 'Error',
  }
  // D1 (3.0.1): the probe itself only asks the fixed default address whether
  // something answers there, it does not know, and cannot say, whether LU
  // has this backend switched OFF in Settings. Reachable-but-off used to read
  // as plain "Reachable", telling a customer with Ollama installed but turned
  // off that it is in use when it plainly is not. This is the half of the fix
  // this file can make on its own: the word changes to name both facts at
  // once. The other half, asking the CONFIGURED address instead of the
  // hard-coded default, is Rust (health.rs) and stays open (see report).
  const label = probe.status === 'ok' && switchedOff ? `${labels.ok}, switched off` : labels[probe.status]
  // Emerald reads as "in use", which is exactly the wrong colour once the
  // sentence itself says the opposite, the quiet grey used for the other
  // off states says so at a glance too.
  const color = probe.status === 'ok' && switchedOff ? RUHIG : colors[probe.status]
  return (
    <span
      className={`t-micro px-1.5 py-0.5 rounded border font-medium ${color}`}
      title={probe.detail || probe.endpoint}
    >
      {label}
    </span>
  )
}

/**
 * R8-Nachzug (LM-Studio-Adresse, 2026-09-18): Rust besitzt keinen eigenen
 * Speicherplatz fuer die LM-Studio-Basis (anders als Ollama/ComfyUI, die es
 * selbst startet), also liest der Aufrufer seinen eigenen Provider-Store und
 * reicht die konfigurierte Adresse als Befehlsargument durch, statt ein
 * zweites AppState-Feld nur fuer einen Wert zu pflegen, den Rust ohnehin nie
 * selbst setzt. Als eigene, exportierte Funktion, damit der Argumentname
 * `lmStudioBase` (Tauri wandelt ihn nach camelCase fuer `lm_studio_base`,
 * siehe health.rs) und die Erkennung beider Schreibweisen ("LM Studio",
 * "LMStudio") direkt getestet werden koennen, ohne die ganze Komponente zu
 * rendern (B3/F5-Nachbesserung, review-w2rust.md).
 *
 * Nutzt den kanonischen Helfer `isLmStudioProvider` (statt eines eigenen
 * `includes('lm studio')`), der auch einen Slot-Namen wie "LMStudio" erkennt,
 * genau wie modelStore.ts und ModelSelector.tsx es bereits tun. Eine zweite,
 * engere Wahrheit fuer denselben Begriff haette denselben Bug fuer diese
 * Schreibweise offen gelassen.
 */
export function lmStudioBaseArg(
  openaiSlot: { name?: string; baseUrl?: string } | undefined,
): { lmStudioBase: string | undefined } {
  return { lmStudioBase: isLmStudioProvider(openaiSlot?.name) ? openaiSlot?.baseUrl : undefined }
}

function TroubleshootSection() {
  const [report, setReport] = useState<SystemHealthReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [hinweis, setHinweis] = useState<TroubleshootHinweis | null>(null)
  // D1 (3.0.1): the one fact the probe itself cannot know, see ProbeBadge.
  const ollamaEnabled = useProviderStore((s) => s.providers.ollama.enabled)

  const run = async () => {
    setLoading(true)
    setHinweis(null)
    try {
      const openaiSlot = useProviderStore.getState().providers.openai
      const r = await backendCall<SystemHealthReport>('system_health', lmStudioBaseArg(openaiSlot))
      setReport(r)
    } catch (e) {
      setHinweis(troubleshootHinweis(e, isTauri()))
    } finally {
      setLoading(false)
    }
  }

  // Auto-run on first open so the panel never starts empty.
  useEffect(() => {
    void run()
  }, [])

  return (
    <div className="space-y-2">
      <p className="t-micro text-gray-500 leading-relaxed">
        One-shot probe of the local backends and host facts. Use this when
        the app behaves oddly. Most "model not found" / {isMlxImageHost() ? '"backend doesn\'t respond"' : '"ComfyUI doesn\'t respond"'} issues become obvious here.
      </p>

      {hinweis && (
        <div
          className={`rounded-lg p-2.5 t-micro ${
            hinweis.art === 'grenze'
              ? 'bg-white/[0.03] border border-white/[0.08] text-gray-400'
              : 'bg-red-500/[0.08] border border-red-500/20 text-red-400'
          }`}
        >
          <p className="leading-relaxed">{hinweis.titel}</p>
          {hinweis.detail && (
            <p className="mt-1 font-mono t-micro opacity-70 break-all">{hinweis.detail}</p>
          )}
        </div>
      )}

      {/* Audit #01, where the log file is. Above the probe result because
          "send us the log" is the most common outcome of opening this panel. */}
      <LogFileSettings />

      {report && (
        <div className="space-y-2">
          {/* Backends */}
          <div>
            <SettingsSubhead>Backends</SettingsSubhead>
            <div className="set-row">
              <span className="t-body text-gray-700 dark:text-gray-300">Ollama</span>
              <ProbeBadge probe={report.ollama} switchedOff={!ollamaEnabled} />
            </div>
            {!isMlxImageHost() && (
              <div className="set-row">
                <span className="t-body text-gray-700 dark:text-gray-300">ComfyUI</span>
                <ProbeBadge probe={report.comfyui} />
              </div>
            )}
            <div className="set-row">
              <span className="t-body text-gray-700 dark:text-gray-300">LM Studio</span>
              <ProbeBadge probe={report.lm_studio} />
            </div>
          </div>

          {/* Host facts */}
          <div>
            <SettingsSubhead>This computer</SettingsSubhead>
            <div className="flex items-center justify-between py-1 t-control">
              <span className="text-gray-500">LU version</span>
              <span className="text-gray-700 dark:text-gray-300 font-mono">v{report.version}</span>
            </div>
            <div className="flex items-center justify-between py-1 t-control">
              <span className="text-gray-500">OS</span>
              <span className="text-gray-700 dark:text-gray-300 font-mono">{report.host.os} {report.host.os_version}</span>
            </div>
            <div className="flex items-center justify-between py-1 t-control">
              <span className="text-gray-500">Arch / CPUs</span>
              <span className="text-gray-700 dark:text-gray-300 font-mono">{report.host.arch} / {report.host.cpu_count}</span>
            </div>
            <div className="flex items-center justify-between py-1 t-control">
              <span className="text-gray-500">RAM</span>
              <span className="text-gray-700 dark:text-gray-300 font-mono">{report.host.ram_gb} GB</span>
            </div>
            <div className="flex items-center justify-between py-1 t-control">
              <span className="text-gray-500">Disk free (home)</span>
              {/* Unter 10 GB passt kein Modell mehr und keine ComfyUI-Umgebung:
                  das ist der Grund, aus dem der Nutzer diese Seite meist
                  aufmacht, also der Fehlerton statt des alten Gelbs. */}
              <span className={`font-mono ${report.host.disk_free_gb < 10 ? HINWEIS_TEXT.fehler : 'text-gray-300'}`}>
                {report.host.disk_free_gb} GB
              </span>
            </div>
            {/* Not on a Mac: it has no graphics memory of its own, the RAM row
                above IS the pool its graphics unit draws from, and the row
                could only ever read "not detected" there. */}
            {!isMacOS() && (
            <div className="flex items-center justify-between py-1 t-control">
              <span className="text-gray-500">VRAM (GPU)</span>
              <span className="text-gray-700 dark:text-gray-300 font-mono">
                {report.host.vram_total_gb != null
                  ? (report.host.vram_free_gb != null
                      ? `${report.host.vram_free_gb} / ${report.host.vram_total_gb} GB free`
                      : `${report.host.vram_total_gb} GB`)
                  : 'not detected'}
              </span>
            </div>
            )}
          </div>
        </div>
      )}

      <button
        onClick={run}
        disabled={loading}
        className="set-btn"
      >
        {loading ? 'Probing…' : 'Re-probe'}
      </button>
    </div>
  )
}
