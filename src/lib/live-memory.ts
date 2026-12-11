/**
 * Live memory for the meters at the foot of the Model Manager's rail (A137).
 *
 * The Rust side (`memory_live`, commands/memory_live.rs) answers working
 * memory, every graphics card with memory of its own, and on a Mac the part
 * of the one shared pool the graphics hold. This file reads it about once a
 * second while the page is open and in front, and turns it into the rows the
 * meters draw. Nothing is asked while the app is in the background, and
 * nothing at all where the command is not there (the browser dev surface).
 */
import { useEffect, useState } from 'react'
import { backendCall, isTauri } from '../api/backend'

const GIB = 1024 ** 3

export interface CardUse { name: string; used: number; total: number }
export interface LiveMemory {
  ram: { used: number; total: number } | null
  gpus: CardUse[]
  unified: boolean
  gpuHeld: number | null
  chip: string | null
}

export type MeterKind = 'vram' | 'ram' | 'shared'

/** One meter as it is drawn: a bar, a figure, a tooltip. */
export interface MeterRow {
  kind: MeterKind
  label: string
  used: number
  total: number
  /** Share of `total` filled, 0..1. */
  fill: number
  /** A Mac: the graphics' part of the pool, 0..1, drawn inside the fill. */
  gpuFill: number | null
  /** "6.1 / 16 GB" */
  figure: string
  /** The tooltip, one line each. */
  details: string[]
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The command's answer, checked. Null for anything that is not one. */
export function parseLiveMemory(raw: unknown): LiveMemory | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const ramRaw = r.ram as Record<string, unknown> | null | undefined
  const ram = ramRaw && isNum(ramRaw.used) && isNum(ramRaw.total) && ramRaw.total > 0 ? { used: ramRaw.used, total: ramRaw.total } : null
  const gpus = Array.isArray(r.gpus)
    ? (r.gpus as Array<Record<string, unknown>>).filter((g) => g && isNum(g.used) && isNum(g.total) && g.total > 0)
        .map((g) => ({ name: typeof g.name === 'string' && g.name ? g.name : 'Graphics card', used: g.used as number, total: g.total as number }))
    : []
  return {
    ram,
    gpus,
    unified: r.unified === true,
    gpuHeld: isNum(r.gpuHeld) ? r.gpuHeld : null,
    chip: typeof r.chip === 'string' && r.chip ? r.chip : null,
  }
}

/** Gigabytes as the meters say them: one decimal below 100. */
export function gb(bytes: number): string {
  const v = bytes / GIB
  return v >= 99.95 ? String(Math.round(v)) : v.toFixed(1)
}

/** "6.1 / 16 GB": the total is a size, said the way the box says it. */
export function figure(used: number, total: number): string {
  return `${gb(used)} / ${Math.round(total / GIB)} GB`
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/**
 * The meters to draw. A PC: graphics memory (all cards together, one line
 * per card in the tooltip) when a card was measured, then working memory.
 * A Mac: one meter for the one pool, the graphics' part inside it, because
 * two meters there would show the same gigabytes twice.
 */
export function meterRows(m: LiveMemory | null): MeterRow[] {
  if (!m) return []
  const rows: MeterRow[] = []
  if (m.unified) {
    if (!m.ram) return []
    const held = m.gpuHeld !== null ? Math.min(m.gpuHeld, m.ram.used) : null
    rows.push({
      kind: 'shared',
      label: 'Memory',
      used: m.ram.used,
      total: m.ram.total,
      fill: clamp01(m.ram.used / m.ram.total),
      gpuFill: held !== null ? clamp01(held / m.ram.total) : null,
      figure: figure(m.ram.used, m.ram.total),
      details: [
        `${m.chip ?? 'This Mac'}: ${figure(m.ram.used, m.ram.total)} in use`,
        ...(held !== null ? [`Graphics (models on the GPU): ${gb(held)} GB`] : []),
        'Processor and graphics share this memory.',
      ],
    })
    return rows
  }
  if (m.gpus.length > 0) {
    const used = m.gpus.reduce((s, g) => s + g.used, 0)
    const total = m.gpus.reduce((s, g) => s + g.total, 0)
    rows.push({
      kind: 'vram',
      label: 'VRAM',
      used,
      total,
      fill: clamp01(used / total),
      gpuFill: null,
      figure: figure(used, total),
      details: m.gpus.map((g) => `${g.name}: ${figure(g.used, g.total)}`),
    })
  }
  if (m.ram) {
    rows.push({
      kind: 'ram',
      label: 'RAM',
      used: m.ram.used,
      total: m.ram.total,
      fill: clamp01(m.ram.used / m.ram.total),
      gpuFill: null,
      figure: figure(m.ram.used, m.ram.total),
      details: [`Working memory: ${figure(m.ram.used, m.ram.total)} in use`],
    })
  }
  return rows
}

export const LIVE_MEMORY_INTERVAL_MS = 1000
/** Failures in a row after which the meters stop asking (no such command). */
export const LIVE_MEMORY_GIVE_UP = 3

/**
 * The live reading while the calling component is mounted. Asks once a
 * second, never two at a time, not while the window is hidden, and no more
 * after three failures in a row. Null until the first answer.
 */
export function useLiveMemory(read: () => Promise<unknown> = () => backendCall('memory_live')): LiveMemory | null {
  const [value, setValue] = useState<LiveMemory | null>(null)
  useEffect(() => {
    if (!isTauri()) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    let busy = false
    let failures = 0
    const schedule = () => {
      if (timer) clearTimeout(timer)
      timer = alive && failures < LIVE_MEMORY_GIVE_UP ? setTimeout(tick, LIVE_MEMORY_INTERVAL_MS) : null
    }
    const tick = async () => {
      timer = null
      if (!alive || busy) return
      if (typeof document !== 'undefined' && document.hidden) return // visibilitychange restarts it
      busy = true
      try {
        const parsed = parseLiveMemory(await read())
        if (!alive) return
        failures = 0
        setValue(parsed)
      } catch {
        failures += 1
        if (alive && failures >= LIVE_MEMORY_GIVE_UP) setValue(null)
      } finally {
        busy = false
      }
      schedule()
    }
    const onVisible = () => {
      if (!document.hidden && !timer && !busy) void tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
    // `read` is a seam for tests; a new function each render must not restart the loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return value
}
