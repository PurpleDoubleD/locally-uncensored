// GH #235: one setting frees the memory of a chat model nobody uses, on the
// LU Engine, Ollama and LM Studio alike. It used to sit in the LU Engine
// section, which only shows when LU runs its own engine.
import { useSettingsStore } from '../../stores/settingsStore'
import { InlineToggle } from './InlineToggle'
import { SettingRow } from './SettingRow'
import { loadsChatModelAtStart } from '../../lib/engine-load-at-start'
import { ENGINE_IDLE_UNLOAD_CHOICES, idleUnloadLabel, idleUnloadMinutes } from '../../lib/engine-idle-unload'

/** The note under the choice, so it says what Never means on each backend. */
export const IDLE_UNLOAD_NOTE =
  'LU Engine, Ollama and LM Studio keep a model in memory, with what it has already read of the chat, so a follow-up starts at once. With a time set, each frees that memory after the model went unused that long; the next message loads it and reads the chat again, which takes a moment. With Never, the LU Engine and LM Studio keep the model and Ollama frees it after 30 minutes.'

export function IdleUnloadSetting() {
  const idleMinutes = useSettingsStore((s) => idleUnloadMinutes(s.settings.engineIdleUnloadMinutes))
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  return (
    <SettingRow label="Unload the chat model when unused" htmlFor="engine-idle-unload" hint={IDLE_UNLOAD_NOTE}>
      <select
        id="engine-idle-unload"
        value={idleMinutes}
        onChange={(e) => updateSettings({ engineIdleUnloadMinutes: Number(e.target.value) })}
        className="set-field"
        data-testid="engine-idle-unload"
      >
        {ENGINE_IDLE_UNLOAD_CHOICES.map((m) => (
          <option key={m} value={m}>{idleUnloadLabel(m)}</option>
        ))}
      </select>
    </SettingRow>
  )
}

/** B3 (3.1.9): whether LU loads the LU Engine chat model when it starts. */
export function LoadAtStartSetting() {
  const on = useSettingsStore((s) => loadsChatModelAtStart(s.settings))
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  return (
    <InlineToggle
      testId="load-chat-model-at-start"
      label="Load the chat model at start"
      enabled={on}
      onChange={() => updateSettings({ loadChatModelAtStart: !on })}
      hint="LU loads the model you chat with when it starts, so your first message gets an answer right away. Off keeps that memory free for games and other apps until you send a message."
    />
  )
}
