import { usePermissionStore } from '../../stores/permissionStore'
import type { ToolCategory, PermissionLevel } from '../../api/mcp/types'
import { X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useComputerStore } from '../../stores/computerStore'
import { useModelStore } from '../../stores/modelStore'
import { forgetAlwaysAllowedApp } from '../../api/computer-use'
import { executorCandidates, modelSeesImages } from '../../api/computer-executor'
import { getComputerStatus } from '../../api/computer'
import { isMacOS } from '../../api/backend'
import { ComputerPermissionRows, PERMISSION_STALE_HINT, allPermissionsGranted, useComputerPermissions } from '../computer/ComputerPermissions'
import { useGraphicsCardGb } from '../../hooks/useGraphicsMemory'
import {
  BETA_SCREEN_MODEL_NOTE,
  BETA_SCREEN_MODEL_TAG,
  chatScreenModelHint,
  betaScreenModel,
  separateScreenModelHint,
  separateScreenModelTag,
} from '../../lib/computer/screen-model-hint'
import { Select, type SelectOption } from '../create/ui/Select'
import { displayModelName } from '../../api/providers'
import { MoreSettings, Segmented, SettingRow, SettingSwitch } from './SettingRow'
import { computerOffLimitsLine } from '../../lib/mac-pc-words'
import { BetaMark } from '../ui/BetaMark'
import { betaNote, computerControlMacNote } from '../../lib/beta'
import { declaredVision } from '../../lib/model-compatibility'

// Image generation is fully wired in the chat agent path and shares the exact
// confirm-gate the live `video` category uses, but this selector stayed locked
// ("Coming Soon") on the desktop, so users could not switch image gen to Auto.
// That was a user's "you cannot change image generation to auto accept" (web
// app, 2026-06-23), unlocked for WEB only at the time with the note that the
// desktop .exe keeps 2.5.5 behavior "until a desktop release flips it there
// too". 2.5.9 is that release: the lock is gone on both surfaces, matching
// PermissionOverrideBar, which has had an empty LOCKED set all along.
//
// `video` was missing from this list entirely even though it is a real category
// with a real permission (live since 2.5.3) — so the chat bar could toggle it
// while Settings could not see it. Added.

const CATEGORIES: {
  key: ToolCategory
  label: string
  description: string
}[] = [
  { key: 'web', label: 'Web Access', description: 'Search & fetch web pages' },
  { key: 'system', label: 'System Info', description: 'OS info, process list' },
  // "anywhere" stimmte nie: die Dateiwerkzeuge bleiben im Arbeitsordner des
  // Chats, der Sandbox oder dem Ordner aus dem Dialog (resolve_path in
  // commands/filesystem.rs). Discord 28.09.2026: alles auf Auto und
  // trotzdem kein Zugriff auf die eigenen Dateien.
  // Confirm fragt nur vor dem Schreiben: Lesen im eigenen Ordner laeuft ohne
  // Karte (WORKSPACE_READ_TOOLS, Gegenprobe 01.10.2026), das sagt der Satz.
  { key: 'filesystem', label: 'Filesystem', description: "Read, write, search files in the chat's working folder. Reading there never asks" },
  { key: 'image', label: 'Image Generation', description: 'Generate images' },
  { key: 'video', label: 'Video Generation', description: 'Generate video' },
  // B12: MCP tools hingen frueher an dieser Zeile, ohne dass es dastand.
  { key: 'workflow', label: 'Workflows', description: 'Saved agent workflows and sub agents. Not MCP server tools' },
  // Eigene Zeile fuer jedes Werkzeug eines MCP-Servers: ein Server kann
  // Befehle ausfuehren und Dateien schreiben, und Terminal oder Filesystem
  // decken ihn nicht ab. Darum steht sie per Vorgabe auf Ask First.
  { key: 'mcp', label: 'MCP / External Tools', description: 'Every tool of a connected MCP server, including ones that run commands or write files' },
  { key: 'terminal', label: 'Terminal / Shell', description: 'Execute commands, run code' },
  { key: 'desktop', label: 'Desktop Control', description: 'Screenshots, and clicking and typing in the LU browser. Blocked also switches computer control off' },
]

const LEVEL_OPTIONS: { value: PermissionLevel; label: string }[] = [
  { value: 'blocked', label: 'Blocked' },
  { value: 'confirm', label: 'Ask first' },
  { value: 'auto', label: 'Auto' },
]

/** Three questions instead of nine rows: what may the agent look at, change,
 *  and run. A group sets all its categories at once; the single ones are one
 *  click further. */
const GROUPS: { label: string; hint: string; keys: readonly ToolCategory[] }[] = [
  { label: 'Look things up', hint: 'Web pages and information about this computer.', keys: ['web', 'system'] },
  { label: 'Create and change files', hint: 'Files in the working folder, pictures, videos and saved workflows. Reading in that folder never asks.', keys: ['filesystem', 'image', 'video', 'workflow'] },
  { label: 'Run and control', hint: 'Terminal commands, code, MCP servers and the desktop. Ask first is the safe choice here.', keys: ['terminal', 'mcp', 'desktop'] },
]

/** The level all categories of a group share, or null when they differ. */
export function groupLevel(levels: Record<ToolCategory, PermissionLevel>, keys: readonly ToolCategory[]): PermissionLevel | null {
  const first = levels[keys[0]]
  return keys.every((k) => levels[k] === first) ? first : null
}

export function PermissionSettings() {
  const { globalPermissions, setGlobalPermission, resetToDefaults } = usePermissionStore()
  const agentBypass = usePermissionStore((s) => s.agentBypass)
  const setAgentBypass = usePermissionStore((s) => s.setAgentBypass)

  return (
    <>
      {/* Ask / Bypass, one switch over the rows below (3.1.7). The same switch
          sits in the Agent chat header. Bypass lifts every Ask first to run
          without a card; Blocked stays blocked. */}
      <SettingRow
        label="Bypass approvals"
        testId="agent-bypass-setting"
        hint={agentBypass
          ? 'On: the agent never asks, not even before web pages. Blocked stays blocked, key and password folders stay closed.'
          : 'Off (Ask): tools set to Ask first ask before they run.'}
      >
        <SettingSwitch label="Bypass approvals" on={agentBypass} onChange={() => setAgentBypass(!agentBypass)} />
      </SettingRow>

      {GROUPS.map((g) => {
        const level = groupLevel(globalPermissions, g.keys)
        return (
          <SettingRow key={g.label} label={g.label} hint={g.hint} testId="permission-group" after={level === null ? <span className="t-micro text-gray-500">Mixed</span> : undefined}>
            <Segmented label={g.label} value={level} options={LEVEL_OPTIONS} onPick={(v) => g.keys.forEach((k) => setGlobalPermission(k, v))} />
          </SettingRow>
        )
      })}

      <MoreSettings label="single tools">
        {CATEGORIES.map(({ key, label, description }) => (
          <SettingRow key={key} label={label} hint={description}>
            <Segmented label={label} value={globalPermissions[key]} options={LEVEL_OPTIONS} onPick={(v) => setGlobalPermission(key, v)} />
          </SettingRow>
        ))}
      </MoreSettings>

      <div className="pt-1">
        <button type="button" onClick={resetToDefaults} className="set-btn">Reset to defaults</button>
      </div>
    </>
  )
}

/** Computer control. Off until the user turns it on: while it is off the tool
 *  is not offered to any model, so existing chats do not change. */
export function ComputerControlSettings() {
  const computerEnabled = useComputerStore((s) => s.enabled)
  const setComputerEnabled = useComputerStore((s) => s.setEnabled)
  const alwaysAllowed = useComputerStore((s) => s.alwaysAllowed)
  return (
    <div data-testid="computer-control-settings">
      <SettingRow
        label="Computer control"
        after={<BetaMark feature="computer-control" />}
        hint={<>
          <p>Lets a model see your screen and use mouse and keyboard in apps you approve. You confirm every action unless you switch a session to autonomous.</p>
          {/* Said in the open here, not only on hover: this is the switch. */}
          {betaNote('computer-control') && <p className="pt-1" data-testid="computer-control-beta-note">{betaNote('computer-control')}</p>}
          {computerControlMacNote(isMacOS()) && <p className="pt-1" data-testid="computer-control-mac-note">{computerControlMacNote(isMacOS())}</p>}
          <p className="pt-1">{computerOffLimitsLine(isMacOS())}</p>
        </>}
      >
        <SettingSwitch label="Computer control" on={computerEnabled} onChange={() => setComputerEnabled(!computerEnabled)} />
      </SettingRow>
      {computerEnabled && isMacOS() && <MacPermissions />}
      <ScreenModelPicker />
      <SettingRow
        label="Always allowed apps"
        hint={alwaysAllowed.length === 0 ? 'None. An app lands here when you choose "Always allow" in its question.' : undefined}
        below={alwaysAllowed.length === 0 ? undefined : (
          <ul className="space-y-1">
            {alwaysAllowed.map((app) => (
              <li key={app.key} className="flex items-center gap-2">
                <span className="t-control text-gray-700 dark:text-gray-300 min-w-0 truncate">{app.name}</span>
                <span className="t-mono text-gray-500 min-w-0 truncate flex-1">{app.key}</span>
                <button type="button" onClick={() => void forgetAlwaysAllowedApp(app.key)} aria-label={`Stop always allowing ${app.name}`} className="set-btn">
                  <X size={11} /> Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      />
    </div>
  )
}

/**
 * macOS grants computer control two permissions, and until it has, nothing
 * works. Shown right under the switch, so they can be granted before the
 * first task instead of in the middle of it. Gone once both are there.
 */
function MacPermissions() {
  const granted = useComputerPermissions(true)
  if (!granted || allPermissionsGranted(granted)) return null
  return (
    <div className="set-block" data-testid="computer-permissions-settings">
      <p className="t-micro text-gray-700 dark:text-gray-300">macOS has to allow computer control before it works:</p>
      <ComputerPermissionRows granted={granted} className="mt-1.5" />
      <p className="t-micro text-gray-500 mt-1.5">{PERMISSION_STALE_HINT}</p>
    </div>
  )
}

const CHAT_MODEL = ''

/**
 * Which model looks at the screen during a task. The chat model does, also
 * when it cannot see: it then works from the element list of the window, and
 * is told so here. A second local model is offered with what it costs.
 */
function ScreenModelPicker() {
  const models = useModelStore((s) => s.models)
  const activeModel = useModelStore((s) => s.activeModel)
  const chosen = useComputerStore((s) => s.executorModel)
  const setExecutorModel = useComputerStore((s) => s.setExecutorModel)
  const cardGb = useGraphicsCardGb()
  const candidates = useMemo(() => executorCandidates(models), [models])
  // A choice that left the list (a deleted download) counts as no choice,
  // which is also how a task treats it.
  const picked = chosen ? candidates.find((c) => c.name === chosen) ?? null : null
  const value = picked ? picked.name : CHAT_MODEL
  // The answer belongs to the model it was asked for. Until it is in, nothing is claimed.
  const chatDeclares = useModelStore((s) => declaredVision(s.models.find((m) => m.name === s.activeModel)))
  const [checked, setChecked] = useState<{ model: string; sees: boolean } | null>(null)
  const chatSees = checked && checked.model === activeModel ? checked.sees : null
  const [treeAvailable, setTreeAvailable] = useState<boolean | null>(null)

  useEffect(() => {
    if (!activeModel) return
    let current = true
    const note = (sees: boolean) => { if (current) setChecked({ model: activeModel, sees }) }
    void modelSeesImages(activeModel).then(note, () => note(false))
    return () => { current = false }
    // Asked again when the list changes its mind about the model: an image
    // part that was just added turns a model that could not see into one
    // that can, under the same name.
  }, [activeModel, chatDeclares])

  useEffect(() => {
    let current = true
    void getComputerStatus().then(
      (status) => { if (current) setTreeAvailable(status.ok && status.treeAvailable) },
      () => { if (current) setTreeAvailable(false) },
    )
    return () => { current = false }
  }, [])

  const options = useMemo<SelectOption[]>(() => {
    const tag = separateScreenModelTag(cardGb)
    const marks = (name: string, separate: boolean) => {
      const tags = [
        ...(separate && tag ? [{ label: tag, tone: 'quiet' as const }] : []),
        ...(betaScreenModel(name) ? [{ label: BETA_SCREEN_MODEL_TAG, tone: 'quiet' as const }] : []),
      ]
      return tags.length > 0 ? tags : undefined
    }
    const note = (name: string, text: string | null) =>
      [text, betaScreenModel(name) ? BETA_SCREEN_MODEL_NOTE : null].filter(Boolean).join(' ') || undefined
    return [
      { value: CHAT_MODEL, label: 'Same as the chat model' },
      // The chat model picked by name is still one model: nothing to swap, nothing to warn about.
      ...candidates.filter((c) => c.where === 'local').map((c) => (c.name === activeModel
        ? { value: c.name, label: c.label, group: 'On this computer', title: note(c.name, null), tags: marks(c.name, false) }
        : {
            value: c.name, label: c.label, group: 'On this computer', title: note(c.name, separateScreenModelHint(cardGb)),
            tags: marks(c.name, true),
          })),
      ...candidates.filter((c) => c.where === 'cloud').map((c) => ({ value: c.name, label: c.label, group: 'LU Cloud' })),
    ]
  }, [candidates, cardGb, activeModel])

  const baseHint = picked && picked.name !== activeModel
    ? picked.where === 'local'
      ? separateScreenModelHint(cardGb)
      : 'It gets the screenshots and picks each click. The pictures of your screen go to LU Cloud for that.'
    : chatScreenModelHint({
        chatModel: activeModel ? displayModelName(activeModel) : null,
        sees: chatSees,
        treeAvailable,
      })
  // The model that does the looking, whether picked here or as the chat model.
  const looking = picked?.name ?? activeModel
  const hint = looking && betaScreenModel(looking) ? `${baseHint} ${BETA_SCREEN_MODEL_NOTE}` : baseHint

  return (
    <SettingRow
      testId="computer-screen-model"
      label="Model that looks at the screen"
      hint={<span data-testid="computer-screen-model-hint">{hint}</span>}
    >
        {/* The app's own list, a sheet that stays inside the window. */}
        <Select
          ariaLabel="Model that looks at the screen"
          options={options}
          value={value}
          onChange={(next) => setExecutorModel(next === CHAT_MODEL ? null : next)}
          size="sm"
          align="right"
          className="w-[230px] shrink-0"
        />
    </SettingRow>
  )
}
