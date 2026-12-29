/**
 * The way on after "the graphics card ran out of memory" (A188), under the
 * answer it stopped. In a plain chat the answer is written again right away.
 * An Agent or Code run is not: its steps may have changed files, so the engine
 * is only made ready and the person says how to go on.
 */
import { useState } from 'react'
import { Loader2, RotateCcw } from 'lucide-react'
import { restartWithMoreRoom } from '../../api/more-room'

interface Props {
  how: 'retry' | 'restart'
  model: string | undefined
  /** Writes the answer again. Absent while something else is generating. */
  onRetry?: () => void
}

export function MoreRoomButton({ how, model, onRetry }: Props) {
  const [state, setState] = useState<'idle' | 'busy' | 'ready'>('idle')
  const [error, setError] = useState<string | null>(null)
  const press = async () => {
    setState('busy')
    setError(null)
    try {
      await restartWithMoreRoom(model)
      setState('ready')
      if (how === 'retry') onRetry?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setState('idle')
    }
  }
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 t-control" data-testid="more-room">
      {state === 'ready' ? (
        <span className="text-gray-500 dark:text-gray-400">
          {how === 'retry' ? 'The model is loaded again with more room.' : 'The model is loaded again with more room. Send a message to go on.'}
        </span>
      ) : (
        <button
          type="button"
          disabled={state === 'busy' || (how === 'retry' && !onRetry)}
          onClick={() => void press()}
          title="Loads the model again and leaves 1 GB more of the graphics card free. Answers get slower. Your settings stay as they are."
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-gray-800 dark:text-gray-100 border border-gray-300 dark:border-white/15 hover:bg-gray-100 dark:hover:bg-white/[0.06] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {state === 'busy' ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
          {state === 'busy' ? 'Loading the model again' : how === 'retry' ? 'Try again with more room' : 'Load again with more room'}
        </button>
      )}
      {error ? <span className="basis-full text-red-600 dark:text-red-300 break-words">{error}</span> : null}
    </div>
  )
}
