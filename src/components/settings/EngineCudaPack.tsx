// 314-CUDA: the LU Engine on CUDA instead of Vulkan, for NVIDIA cards. A pack
// downloaded on request (NVIDIA's runtime from nvidia.com, LU's module from a
// LU release) and the choice Auto / CUDA / Vulkan. Everything that decides
// lives in Rust (commands/engine_cuda.rs); this shows it and passes the
// buttons on. Only on Windows and Linux with an NVIDIA card.

import { useCallback, useEffect, useState } from 'react'
import { backendCall, isTauri, openExternal } from '../../api/backend'
import { downloadSuffix, formatBytes } from '../../lib/formatters'
import { Hinweis } from '../ui/Hinweis'
import { HINWEIS_TEXT } from '../../lib/hinweis'

export type EngineGpuBackend = 'auto' | 'cuda' | 'vulkan'

export interface CudaPackStatus {
  supported: boolean
  available: boolean
  installed: boolean
  mode: EngineGpuBackend
  cudaVersion: string
  cudaPublished: string
  llamaCommit: string
  downloadBytes: number
  nvidiaSource: string
  moduleSource: string | null
  licenseUrl: string
  minDriver: number
  cards: { index: number; name: string; driver: string; compute: string | null }[]
  fitNotes: string[]
  install: { running: boolean; cancelling: boolean; done: number; total: number; speed: number; phase: string; error: string | null }
  runningOn: 'cuda' | 'vulkan' | null
  note: string | null
}

const MODES: [EngineGpuBackend, string, string][] = [
  ['auto', 'Auto (recommended)', 'CUDA when the pack is installed and the chat runs on an NVIDIA card that fits it, Vulkan otherwise.'],
  ['cuda', 'CUDA', 'CUDA whenever the pack allows it. When it cannot, the chat runs on Vulkan and says why.'],
  ['vulkan', 'Vulkan', 'Always Vulkan, as before the pack existed.'],
]

/** Shown only where the pack exists and an NVIDIA card is there. */
export function cudaPackVisible(status: CudaPackStatus | null, gpus: { vendor: string }[]): boolean {
  if (!status?.supported) return false
  return status.cards.length > 0 || gpus.some((g) => g.vendor === 'nvidia')
}

/** The line under the bar: bytes of bytes, speed and time left. */
export function cudaProgressLine(install: CudaPackStatus['install']): string {
  const head = install.cancelling ? 'Stopping' : install.phase || 'Downloading'
  return `${head}${downloadSuffix({ progress: install.done, total: install.total, speed: install.speed })}`
}

export function EngineCudaPack({ gpus }: { gpus: { vendor: string }[] }) {
  const [status, setStatus] = useState<CudaPackStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [changed, setChanged] = useState(false)

  const refresh = useCallback(() => {
    backendCall<CudaPackStatus>('engine_cuda_status')
      .then((s) => setStatus(s))
      .catch(() => setStatus(null))
  }, [])

  useEffect(() => {
    if (!isTauri()) return
    let live = true
    backendCall<CudaPackStatus>('engine_cuda_status')
      .then((s) => { if (live) setStatus(s) })
      .catch(() => { if (live) setStatus(null) })
    return () => { live = false }
  }, [])

  // While the download runs, follow it once a second.
  const running = !!status?.install.running
  useEffect(() => {
    if (!running) return
    const t = setInterval(refresh, 1000)
    return () => clearInterval(t)
  }, [running, refresh])

  if (!cudaPackVisible(status, gpus) || !status) return null

  const download = () => {
    setError(null)
    setBusy(true)
    // Answers when the whole pack is in place; the bar follows the status.
    backendCall('engine_cuda_install')
      .catch((e) => setError(String(e)))
      .finally(() => {
        setBusy(false)
        refresh()
      })
    setTimeout(() => refresh(), 300)
  }

  const stop = () => {
    backendCall('cancel_install_job', { id: 'engine-cuda' }).catch(() => {})
    setTimeout(() => refresh(), 300)
  }

  const remove = () => {
    setError(null)
    backendCall('engine_cuda_remove')
      .catch((e) => setError(String(e)))
      .finally(() => refresh())
  }

  const pick = (mode: EngineGpuBackend) => {
    backendCall('engine_cuda_set_mode', { mode })
      .then(() => {
        setChanged(true)
        refresh()
      })
      .catch((e) => setError(String(e)))
  }

  const install = status.install
  const pct = install.total > 0 ? Math.min(100, Math.round((install.done / install.total) * 100)) : 0
  const shownError = error || install.error
  const button = 'px-2 py-1 rounded border border-gray-300 dark:border-white/10 t-micro text-gray-800 dark:text-gray-200 hover:bg-white/[0.06] disabled:opacity-50'

  return (
    <div className="pt-2 border-t border-white/[0.06] space-y-2" data-testid="engine-cuda-pack">
      <div>
        <div className="t-micro text-gray-700 dark:text-gray-300 font-medium">CUDA for the LU Engine (NVIDIA)</div>
        <div className="t-micro text-gray-500 mt-0.5 leading-relaxed">
          Runs the local chat on CUDA instead of Vulkan. Downloaded on request, {formatBytes(status.downloadBytes)}: NVIDIA&apos;s CUDA {status.cudaVersion} runtime from nvidia.com and the CUDA module of this LU Engine from the LU release. Needs NVIDIA driver {status.minDriver} or newer.
        </div>
        <button type="button" className="t-micro underline text-gray-500 hover:text-gray-800 dark:hover:text-gray-200" onClick={() => void openExternal(status.licenseUrl)}>
          NVIDIA CUDA EULA
        </button>
      </div>

      {!status.available && !status.installed && (
        <p className="t-micro text-gray-500" data-testid="engine-cuda-unavailable">The CUDA pack is not available in this build.</p>
      )}

      {status.available && !status.installed && !install.running && (
        <button type="button" className={button} onClick={download} disabled={busy} data-testid="engine-cuda-download">
          Download CUDA pack ({formatBytes(status.downloadBytes)})
        </button>
      )}

      {install.running && (
        <div className="space-y-1" data-testid="engine-cuda-progress">
          <div className="h-1.5 rounded bg-white/[0.06] overflow-hidden">
            <div className="h-full bg-emerald-500" style={{ width: `${pct}%` }} />
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="t-micro text-gray-500">{cudaProgressLine(install)}</span>
            <button type="button" className={button} onClick={stop} disabled={install.cancelling}>Stop</button>
          </div>
        </div>
      )}

      {status.installed && (
        <div className="flex items-center justify-between gap-2" data-testid="engine-cuda-installed">
          <span className="t-micro text-gray-500">
            Installed: CUDA {status.cudaVersion}, module for llama.cpp {status.llamaCommit.slice(0, 12)}.
          </span>
          <button type="button" className={button} onClick={remove} disabled={install.running}>Remove</button>
        </div>
      )}

      {shownError && <Hinweis>{shownError}</Hinweis>}
      {status.fitNotes.map((n) => (
        <Hinweis key={n}>{n}</Hinweis>
      ))}

      <div className="grid grid-cols-1 gap-1" role="radiogroup" aria-label="LU Engine backend">
        {MODES.map(([val, label, help]) => (
          <label key={val} className="flex items-start gap-2 cursor-pointer p-1.5 rounded hover:bg-white/[0.04]">
            <input type="radio" name="engine-gpu-backend" checked={status.mode === val} onChange={() => pick(val)} className="mt-0.5" />
            <span>
              <span className="block t-micro text-gray-700 dark:text-gray-300">{label}</span>
              <span className="block t-micro text-gray-500 leading-relaxed">{help}</span>
            </span>
          </label>
        ))}
      </div>

      {status.runningOn && (
        <p className="t-micro text-gray-500" data-testid="engine-cuda-running-on">
          The loaded chat model runs on {status.runningOn === 'cuda' ? 'CUDA' : 'Vulkan'}.
        </p>
      )}
      {status.note && <Hinweis>{status.note}</Hinweis>}
      {changed && (
        <p className={`t-micro leading-relaxed ${HINWEIS_TEXT.ruhig}`}>Applies the next time a chat model loads.</p>
      )}
    </div>
  )
}
