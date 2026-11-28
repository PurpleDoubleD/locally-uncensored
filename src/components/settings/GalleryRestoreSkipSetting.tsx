/**
 * W66 (Discord feature-requests, 23.11.2026): "Restore from the output folder"
 * brought back the whole ComfyUI output folder, the outputs of the user's own
 * workflows included. The folders listed here are left out of it: not scanned,
 * and entries an earlier look brought back from them leave the gallery. Their
 * files stay on disk.
 */
import { useState } from 'react'
import { X } from 'lucide-react'
import { useSettingsStore } from '../../stores/settingsStore'
import { normalizeSkipFolder } from '../../lib/gallery-restore'

// One array for an unset setting; a new one per read loops the store hook.
const NO_SKIP: string[] = []

export function GalleryRestoreSkipSetting() {
  const skip = useSettingsStore((s) => s.settings.galleryRestoreSkip ?? NO_SKIP)
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  const [draft, setDraft] = useState('')
  const folder = normalizeSkipFolder(draft)
  const already = skip.some((s) => s.toLowerCase() === folder.toLowerCase())

  const add = () => {
    if (!folder || already) return
    updateSettings({ galleryRestoreSkip: [...skip, folder] })
    setDraft('')
  }
  const remove = (name: string) => updateSettings({ galleryRestoreSkip: skip.filter((s) => s !== name) })

  return (
    <div className="space-y-1.5 pt-2" data-testid="gallery-restore-skip">
      <div className="t-micro text-gray-700 dark:text-gray-400">Gallery restore leaves out</div>
      {skip.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {skip.map((name) => (
            <li key={name} className="flex items-center gap-1 pl-2 pr-1 py-0.5 rounded border border-gray-200 dark:border-white/10 t-mono text-gray-700 dark:text-gray-300">
              <span className="[overflow-wrap:anywhere]">{name}</span>
              <button type="button" onClick={() => remove(name)} aria-label={`Restore ${name} again`} title="Restore this folder again"
                className="p-0.5 rounded text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/10">
                <X size={11} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-1.5">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') add() }}
          placeholder="Folder in output, e.g. my_workflows"
          aria-label="Folder to leave out of the gallery restore"
          className="flex-1 min-w-0 px-2 py-1 rounded bg-transparent border border-gray-200 dark:border-white/10 t-micro text-gray-800 dark:text-gray-200 placeholder-gray-500 focus:outline-none focus:border-gray-400 dark:focus:border-white/20"
        />
        <button type="button" onClick={add} disabled={!folder || already}
          className="px-2 py-1 rounded t-micro bg-gray-100 dark:bg-white/10 hover:bg-gray-200 dark:hover:bg-white/15 text-gray-700 dark:text-gray-200 disabled:opacity-40">
          Leave out
        </button>
      </div>
      <p className="t-micro text-gray-500 leading-relaxed">
        {already ? `${folder} is left out already.` : 'Folders below ComfyUI’s output folder, with their subfolders. The files stay where they are.'}
      </p>
    </div>
  )
}
