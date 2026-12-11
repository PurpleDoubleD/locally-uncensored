// The live memory meters at the foot of the Model Manager's rail (A137).
//
// David, 11.12.2026: a small strip at the side, an icon each for graphics
// memory and working memory, filled as full as it is right now, so loading,
// unloading and offloading a model can be seen to have happened. The window
// does not grow: the meters live in the rail's foot, which both faces of the
// page already have. Wide rail: icon, name, figure and a thin bar. Narrow
// rail: the icon over a short bar, the figure in the tooltip.
//
// A machine without a measured card shows no graphics meter at all, never a
// 0. A Mac shows one meter for the one pool, the graphics' share inside it.
import type { ReactNode } from 'react'
import { Gpu, MemoryStick } from 'lucide-react'
import { ICON_SM } from '../ui/icon-size'
import { meterRows, useLiveMemory, type MeterRow } from '../../lib/live-memory'

function Bar({ row, className = '' }: { row: MeterRow; className?: string }) {
  // One tone: a full bar says full by its length (house rule, lib/hinweis.ts).
  const tone = 'bg-lu-accent'
  return (
    <div
      className={`relative h-1 rounded-full overflow-hidden bg-gray-200 dark:bg-white/10 ${className}`}
      role="meter"
      aria-label={`${row.label} in use`}
      aria-valuemin={0}
      aria-valuemax={Math.round(row.total)}
      aria-valuenow={Math.round(row.used)}
      aria-valuetext={row.figure}
    >
      {row.gpuFill !== null ? (
        <>
          {/* A Mac: the whole fill light, the graphics' part of it solid. */}
          <div className={`absolute inset-y-0 left-0 ${tone} opacity-40 transition-[width] duration-[var(--motion-slow)]`} style={{ width: `${row.fill * 100}%` }} />
          <div data-meter-gpu className={`absolute inset-y-0 left-0 ${tone} transition-[width] duration-[var(--motion-slow)]`} style={{ width: `${row.gpuFill * 100}%` }} />
        </>
      ) : (
        <div className={`absolute inset-y-0 left-0 ${tone} transition-[width] duration-[var(--motion-slow)]`} style={{ width: `${row.fill * 100}%` }} />
      )}
    </div>
  )
}

function Icon({ row }: { row: MeterRow }) {
  return row.kind === 'vram'
    ? <Gpu size={ICON_SM} className="shrink-0" aria-hidden />
    : <MemoryStick size={ICON_SM} className="shrink-0" aria-hidden />
}

/** The meters for the rail's foot. Until there is a reading (and where there
 *  never is one, the browser dev surface) it shows `fallback`, or nothing. */
export function LiveMemoryMeters({ className = '', fallback = null }: { className?: string; fallback?: ReactNode }) {
  const rows = meterRows(useLiveMemory())
  if (rows.length === 0) return <>{fallback}</>
  return (
    <div className={`space-y-2 ${className}`} data-testid="live-memory">
      {rows.map((row) => (
        <div key={row.kind} data-meter={row.kind} title={row.details.join('\n')}>
          {/* Wide rail */}
          <div className="hidden lg:block">
            <div className="flex items-center gap-1.5 t-micro text-gray-500 dark:text-gray-400">
              <Icon row={row} />
              <span>{row.label}</span>
              <span className="ml-auto whitespace-nowrap tabular-nums text-gray-700 dark:text-gray-300">{row.figure}</span>
            </div>
            <Bar row={row} className="mt-1" />
          </div>
          {/* Narrow rail: the icon over a short bar. */}
          <div className="lg:hidden flex flex-col items-center gap-1 text-gray-500 dark:text-gray-400">
            <Icon row={row} />
            <Bar row={row} className="w-6" />
          </div>
        </div>
      ))}
    </div>
  )
}
