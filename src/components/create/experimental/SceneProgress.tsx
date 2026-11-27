// W46: where a clip of scenes stands while it renders. One bar per scene
// (done ones full, the running one at its step), one for the whole clip, and
// the time left (lib/video-scenes). The step line above stays the run's own.
import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { useCreateStore } from '../../../stores/createStore'
import { sceneBars, sceneOverall, sceneRemaining } from '../../../lib/video-scenes'
import { formatEta } from '../../../lib/formatters'

export function SceneProgress() {
  const run = useCreateStore((s) => s.sceneRun)
  const progress = useCreateStore((s) => s.progress)
  const sampling = useCreateStore((s) => s.progressPhase === 'sampling')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!run) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [run])
  if (!run) return null
  const bars = sceneBars(run, progress)
  const overall = sceneOverall(run, progress)
  const left = sceneRemaining(run, progress, now, sampling)
  return (
    <div className="w-56 space-y-2" data-testid="scene-progress">
      <div className="flex gap-1" aria-label={`Scene ${run.index + 1} of ${run.total}`}>
        {bars.map((fill, i) => (
          <div key={i} data-testid="scene-bar" title={`Scene ${i + 1}`} className="flex-1 h-1 bg-white/10 rounded-full overflow-hidden">
            <motion.div className="h-full rounded-full bg-lu-accent" initial={false} animate={{ width: `${fill}%` }} transition={{ duration: 0.3 }} />
          </div>
        ))}
      </div>
      <div className="flex items-baseline justify-between t-micro text-gray-500">
        <span>Whole clip · {Math.round(overall)} %</span>
        <span data-testid="scene-time-left">{left === null ? 'Estimating time…' : `About ${formatEta(left)} left`}</span>
      </div>
      <div className="h-1 bg-white/10 rounded-full overflow-hidden" role="progressbar" aria-valuenow={Math.round(overall)} aria-valuemin={0} aria-valuemax={100} aria-label="Whole clip">
        <motion.div className="h-full rounded-full bg-gray-300/70" initial={false} animate={{ width: `${overall}%` }} transition={{ duration: 0.3 }} />
      </div>
    </div>
  )
}
