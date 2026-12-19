import { useState } from 'react'
import { FolderInput, X } from 'lucide-react'
import { useMemoryStore, MEMORY_SCOPE_MAX } from '../../stores/memoryStore'

const FIELD =
  'min-w-0 flex-1 px-1.5 py-0.5 rounded bg-gray-100 dark:bg-white/5 border border-gray-300 dark:border-white/10 text-[0.6rem] text-gray-900 dark:text-white placeholder-gray-500 focus:outline-none focus:border-gray-400 dark:focus:border-white/20'

/**
 * GH #255: move the ticked memories into one project at once. Shows while
 * at least one is ticked. Blank project = all chats. The field starts with
 * the project of the open chat, since that is where story days usually go.
 */
export function MemoryMoveBar({ selected, shown, project, onSelect, onDone }: {
  selected: readonly string[]
  /** Ids of the rows the list shows now, for "Select all shown". */
  shown: readonly string[]
  project?: string
  onSelect: (ids: string[]) => void
  onDone: () => void
}) {
  const [target, setTarget] = useState(project ?? '')
  const [note, setNote] = useState<string | null>(null)
  if (selected.length === 0) return note ? <p role="status" className="text-[0.6rem] text-gray-500 px-0.5">{note}</p> : null

  const move = () => {
    const moved = useMemoryStore.getState().moveMemoriesToProject(selected, target)
    const left = selected.length - moved
    const where = target.trim() ? `project ${target.trim()}` : 'all chats'
    setNote(`${moved} ${moved === 1 ? 'memory' : 'memories'} moved to ${where}${left > 0 ? `, ${left} already there` : ''}.`)
    onDone()
  }

  return (
    <div className="space-y-1 rounded-lg border border-gray-200 dark:border-white/10 px-2 py-1.5 text-[0.6rem] text-gray-500" data-testid="memory-move-bar">
      <div className="flex items-center justify-between gap-2">
        <span>{selected.length} selected</span>
        <span className="flex items-center gap-2">
          {selected.length < shown.length && (
            <button className="underline" onClick={() => onSelect([...shown])}>Select all shown</button>
          )}
          <button className="flex items-center gap-0.5 hover:text-gray-300" onClick={() => { setNote(null); onDone() }} aria-label="Clear selection">
            <X size={10} />
          </button>
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <input
          value={target}
          maxLength={MEMORY_SCOPE_MAX}
          onChange={(e) => setTarget(e.target.value)}
          placeholder="Project ID, blank for all chats"
          aria-label="Project ID"
          className={FIELD}
          data-testid="memory-move-project"
        />
        <button
          onClick={move}
          className="flex items-center gap-1 px-2 py-0.5 rounded bg-white/5 text-gray-400 hover:bg-white/10 shrink-0"
          data-testid="memory-move"
        >
          <FolderInput size={10} /> Move
        </button>
      </div>
    </div>
  )
}
