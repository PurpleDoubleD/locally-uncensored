// @vitest-environment jsdom
// GH #368: ComfyUI died in the first image of a list, and every image after it
// failed with "comfy_upload_image: error sending request", because the upload
// runs before anything that starts ComfyUI again.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const world = vi.hoisted(() => ({
  up: false, bootRounds: 0, managed: true, starting: false, refuse: null as string | null,
  starts: 0, uploads: 0,
}))
vi.mock('../backend', async (orig) => ({
  ...(await orig<typeof import('../backend')>()),
  isTauri: () => true,
  localFetch: vi.fn(async () => {
    if (!world.up && world.starting && world.bootRounds-- <= 0) world.up = true
    if (!world.up) throw new Error('error sending request')
    return new Response('{}')
  }),
  backendCall: vi.fn(async (cmd: string) => {
    if (cmd === 'comfyui_status') return { running: world.up, starting: world.starting, isLocal: true, found: world.managed, complete: world.managed }
    if (cmd === 'start_comfyui') { world.starts++; world.starting = true; return {} }
    if (cmd === 'comfy_upload_image') {
      world.uploads++
      if (!world.up) throw new Error('comfy_upload_image: error sending request for url (http://localhost:8188/upload/image)')
      if (world.refuse) throw new Error(world.refuse)
      return JSON.stringify({ name: 'a.png' })
    }
    return {}
  }),
}))

import { uploadImage, uploadMediaFile } from '../comfyui'

const png = () => {
  const f = new File(['x'], 'a.png', { type: 'image/png' })
  f.arrayBuffer = async () => new Uint8Array([1]).buffer
  return f
}
/** Runs the call with the waiting rounds of the guard skipped. */
async function run<T>(p: Promise<T>): Promise<T> {
  const settled = p.then((v) => ({ v }), (e: unknown) => ({ e }))
  await vi.advanceTimersByTimeAsync(300_000)
  const r = await settled
  if ('e' in r) throw r.e
  return r.v
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(world, { up: false, bootRounds: 3, managed: true, starting: false, refuse: null, starts: 0, uploads: 0 })
})
afterEach(() => vi.useRealTimers())

describe('an upload that finds ComfyUI gone', () => {
  it.each([['image', () => uploadImage(png())], ['media', () => uploadMediaFile(png(), 'a.wav')]])('%s: starts it, waits for the port and sends it once more', async (_n, send) => {
    expect(await run(send())).toBe('a.png')
    expect(world).toMatchObject({ starts: 1, uploads: 2 })
  })

  it('waits for a start that is already under way, as after a crash, and starts no second one', async () => {
    world.starting = true
    expect(await run(uploadImage(png()))).toBe('a.png')
    expect(world.starts).toBe(0)
  })

  it('a ComfyUI that is not LU\'s to start is said in words', async () => {
    world.managed = false
    await expect(run(uploadImage(png()))).rejects.toThrow(/not managed by LU/)
    expect(world).toMatchObject({ starts: 0, uploads: 1 })
  })

  it('an answer of ComfyUI stays that answer', async () => {
    Object.assign(world, { up: true, refuse: 'HTTP 400: bad image' })
    await expect(run(uploadImage(png()))).rejects.toThrow(/HTTP 400: bad image/)
    expect(world).toMatchObject({ starts: 0, uploads: 1 })
  })

  it('an empty file starts nothing', async () => {
    await expect(run(uploadImage(new File([], 'a.png')))).rejects.toThrow(/0 bytes/)
    expect(world).toMatchObject({ starts: 0, uploads: 0 })
  })
})
