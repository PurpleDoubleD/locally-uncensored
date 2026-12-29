/**
 * @vitest-environment jsdom
 *
 * A187 (Discord, 27.12.2026): in the setup, "Connect" to an existing ComfyUI
 * did visibly nothing. The field was empty and only showed the grey example
 * C:\ComfyUI; Connect returned without a word, and so did Re-Scan. A wrong
 * folder said "Invalid path", because Tauri rejects with a string and the
 * screen only read `Error` objects.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useReducer } from 'react'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'

type Handler = (args?: Record<string, unknown>) => unknown
let backend: Record<string, Handler>
const calls: Array<[string, unknown]> = []

vi.mock('../../../api/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/backend')>()),
  isMacOS: () => false,
  isWindows: () => true,
  localFetch: vi.fn(async () => { throw new Error('refused') }),
  backendCall: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args])
    return backend[cmd]?.(args)
  }),
}))

const { ComfyStep } = await import('../ComfyStep')
const { onboardingSkin } = await import('../onboarding-skin')
const { IDLE_INSTALLER, installerReducer } = await import('../installer-state')
const { connectComfyPath } = await import('../../../lib/comfy-connect')

const REASON = 'main.py not found in D:\\Nope or in its ComfyUI subfolder. Pick the folder that holds ComfyUI\'s main.py.'

function Step() {
  const [comfyInstall, comfyDo] = useReducer(installerReducer, IDLE_INSTALLER)
  const fleet = { comfyInstall, comfyDo, pythonInstall: IDLE_INSTALLER, pythonDo: () => {}, secondsOf: () => 0 }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return <ComfyStep skin={onboardingSkin(true)} fleet={fleet as any} step="comfyui" setStep={() => {}} />
}

const field = () => screen.getByLabelText('ComfyUI folder') as HTMLInputElement
const connect = () => fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
const called = (cmd: string) => calls.filter(([c]) => c === cmd)

async function open() {
  render(<Step />)
  await screen.findByRole('button', { name: 'Connect' })
}

beforeEach(() => {
  calls.length = 0
  backend = {
    detect_all_comfyui_installs: () => [],
    find_comfyui: () => ({ found: false, complete: false }),
    set_comfyui_path: (a) => {
      if (a?.path === 'D:\\Nope') throw REASON
      return { status: 'saved', path: 'E:\\AI\\portable\\ComfyUI' }
    },
    start_comfyui: () => ({ status: 'started' }),
  }
})
afterEach(cleanup)

describe('A187: Connect in the setup always answers', () => {
  it('empty field: says that nothing is entered, and the example reads as one', async () => {
    await open()
    expect(field().value).toBe('')
    expect(field().placeholder).toBe('e.g. C:\\ComfyUI')
    connect()
    expect((await screen.findByRole('alert')).textContent).toMatch(/No folder entered yet/)
    expect(called('set_comfyui_path')).toHaveLength(0)
    fireEvent.change(field(), { target: { value: 'E' } })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('wrong folder: shows the reason the backend gave', async () => {
    await open()
    fireEvent.change(field(), { target: { value: 'D:\\Nope' } })
    connect()
    expect((await screen.findByRole('alert')).textContent).toBe(REASON)
    expect(screen.queryByText('ComfyUI is ready')).toBeNull()
    expect(called('start_comfyui')).toHaveLength(0)
  })

  it('right folder on another drive: runs, then shows the folder LU uses', async () => {
    let answer: (v: unknown) => void = () => {}
    backend.set_comfyui_path = () => new Promise((r) => { answer = r })
    await open()
    fireEvent.change(field(), { target: { value: 'E:\\AI\\portable' } })
    connect()
    expect(((await screen.findByRole('button', { name: /Connecting/ })) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => answer({ status: 'saved', path: 'E:\\AI\\portable\\ComfyUI' }))
    expect(screen.getByText('ComfyUI is ready')).toBeTruthy()
    expect(screen.getByText('E:\\AI\\portable\\ComfyUI')).toBeTruthy()
    expect(called('start_comfyui')).toHaveLength(1)
  })

  it('a ComfyUI that does not start is said, and the path stays connected', async () => {
    backend.start_comfyui = () => { throw 'no python' }
    await open()
    fireEvent.change(field(), { target: { value: 'E:\\AI\\portable' } })
    connect()
    expect((await screen.findByRole('alert')).textContent).toMatch(/did not start from it[\s\S]*no python/)
    expect(screen.queryByText('ComfyUI is ready')).toBeNull()
    expect(screen.getByText('E:\\AI\\portable\\ComfyUI')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Continue/ })).toBeTruthy()
  })
})

describe('A187: "I already have ComfyUI…" picks the folder', () => {
  const pick = () => fireEvent.click(screen.getByRole('button', { name: /I already have ComfyUI/ }))

  it('the picked folder is connected at once', async () => {
    backend.pick_folder = () => 'E:\\AI\\portable'
    await open()
    pick()
    expect(await screen.findByText('ComfyUI is ready')).toBeTruthy()
    expect(called('set_comfyui_path')).toEqual([['set_comfyui_path', { path: 'E:\\AI\\portable' }]])
  })

  it('a wrong pick stays in the field with its reason; a cancelled one changes nothing', async () => {
    backend.pick_folder = () => 'D:\\Nope'
    await open()
    pick()
    expect((await screen.findByRole('alert')).textContent).toBe(REASON)
    expect(field().value).toBe('D:\\Nope')
    cleanup()
    calls.length = 0
    backend.pick_folder = () => null
    await open()
    await act(async () => { pick() })
    expect(called('set_comfyui_path')).toHaveLength(0)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('A187: Re-Scan always answers', () => {
  const rescan = () => fireEvent.click(screen.getByRole('button', { name: /Re-Scan/ }))

  it('says that it is looking, and that it found nothing', async () => {
    await open()
    expect(screen.queryByText(/No ComfyUI found/)).toBeNull()
    rescan()
    expect(screen.getByText('Looking for ComfyUI...')).toBeTruthy()
    expect(await screen.findByText(/No ComfyUI found/)).toBeTruthy()
  })

  it('names the reason when the scan itself fails', async () => {
    await open()
    backend.find_comfyui = () => { throw 'disk gone' }
    rescan()
    expect((await screen.findByRole('alert')).textContent).toMatch(/did not run[\s\S]*disk gone/)
  })
})

describe('the one Connect call of the setup and Settings', () => {
  it('a wrong folder from the dev server (200, status error) is no success', async () => {
    backend.set_comfyui_path = () => ({ status: 'error', error: 'main.py not found' })
    expect(await connectComfyPath('/x')).toEqual({ ok: false, reason: 'main.py not found' })
  })
})
