import { useState, type ReactNode } from 'react'
import { HelpMark } from '../ui/HelpMark'

interface Props {
  label: string
  /** Explanation behind a "?" next to the label: hover, or tap to show it below. */
  help?: { text: string; label: string }
  /** Always shown under the label. */
  hint?: ReactNode
  value: number
  min: number
  max: number
  step: number
  onChange: (value: number) => void
  /** What to show for the value when it is not the number itself. */
  display?: string
}

/** A number on a track, as a settings line: name left, track and value right. */
export function SliderControl({ label, help, hint, value, min, max, step, onChange, display }: Props) {
  const [helpOpen, setHelpOpen] = useState(false)
  const pct = ((value - min) / (max - min)) * 100

  return (
    <div className="set-row">
      <div className="min-w-0">
        <span className="flex items-center gap-1 t-body text-gray-700 dark:text-gray-300">
          {label}
          {help && <HelpMark text={help.text} label={help.label} open={helpOpen} onToggle={() => setHelpOpen((v) => !v)} />}
        </span>
        {help && helpOpen && <p className="t-micro leading-relaxed text-gray-500">{help.text}</p>}
        {hint && <div className="t-micro text-gray-500 max-w-[58ch]">{hint}</div>}
      </div>
      <div className="shrink-0 flex items-center gap-3">
        <div className="relative w-[150px] h-5 flex items-center rounded-full focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-lu-accent-edge">
          <div className="absolute inset-x-0 h-1 rounded-full bg-gray-200 dark:bg-white/10" />
          <div className="absolute left-0 h-1 rounded-full bg-lu-accent-edge" style={{ width: `${pct}%` }} />
          {/* Native input (invisible but captures all mouse/touch events) */}
          <input
            type="range"
            min={min}
            max={max}
            step={step}
            value={value}
            aria-label={label}
            aria-valuetext={display}
            onChange={(e) => onChange(parseFloat(e.target.value))}
            className="absolute inset-x-0 w-full cursor-pointer"
            style={{ zIndex: 2, opacity: 0, top: '-4px', height: '28px' }}
          />
          <div
            className="absolute w-3.5 h-3.5 rounded-full bg-white border border-lu-accent-edge pointer-events-none"
            style={{ left: `calc(${pct}% - 7px)`, zIndex: 1 }}
          />
        </div>
        <span className="t-mono min-w-10 text-right whitespace-nowrap text-gray-500 dark:text-gray-400">{display ?? value}</span>
      </div>
    </div>
  )
}
