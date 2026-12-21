// Settings → Agent → Watchers: the notification of the system when a watcher
// ran. Three rows and nothing else (David, 14.11.2026): on or off, the sound,
// and whether a result is worth a notification or only an error.
import { InlineToggle } from './InlineToggle'
import { Segmented, SettingRow } from './SettingRow'
import { useWatcherSettingsStore, type WatcherNotifyOn } from '../../stores/watcherStore'

const CHOICES: { value: WatcherNotifyOn; label: string }[] = [
  { value: 'all', label: 'Results and errors' },
  { value: 'errors', label: 'Errors only' },
]

export function WatcherSettings() {
  const { notify, sound, notifyOn, update } = useWatcherSettingsStore()
  return (
    <div>
      <p className="t-micro text-gray-500 leading-relaxed pb-1">
        System notifications when a watcher has run, also with the window closed. Watchers are made in the chat
        (&ldquo;at 18:00 check …&rdquo;) and run as long as LU is open or in the tray.
      </p>
      <InlineToggle label="Notifications" enabled={notify} onChange={() => update({ notify: !notify })} />
      <InlineToggle label="Sound" enabled={sound && notify} onChange={() => update({ sound: !sound })} />
      <SettingRow label="Notify on">
        <Segmented label="Notify on" value={notifyOn} options={CHOICES} onPick={(v) => update({ notifyOn: v })} disabled={!notify} />
      </SettingRow>
    </div>
  )
}
