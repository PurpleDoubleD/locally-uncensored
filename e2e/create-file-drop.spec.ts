import { test, expect, type Locator, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { routeCloud, seedOnboardingDone, signInViaGate, cloudSwitch } from './support/cloud-mock'
import { openCharacterAction } from './support/character-hub'

/**
 * Issue #498 (A217): "drag and drop still does not work for all other parts".
 * Every place of Create that takes a picture or a video from the file dialog
 * takes it dropped as well (src/lib/file-drop.ts), and a file dropped beside
 * one is refused instead of opened in place of LU. On Linux the page gets
 * the files from the app (src/lib/linux-file-drop.ts); there the drop is a
 * real one of the browser that brings an address and no file, as WebKitGTK
 * does. The reading in Rust is tested in dropped_files.rs.
 */

const CLIP = readFileSync(`${import.meta.dirname}/fixtures/scene-room.mp4`)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const PICTURE = { name: 'face.png', type: 'image/png', bytes: PNG }
const VIDEO = { name: 'room.mp4', type: 'video/mp4', bytes: CLIP }
const CATALOG = [['scail-2', 'SCAIL 2'], ['wan-3.0-video-edit', 'Wan 3.0 Scene']]
  .map(([id, label]) => ({ id, label, kind: 'video', ops: ['studio'], quote_required: true, t2v: false, i2v: false }))

async function open(page: Page, platform: 'mac' | 'windows' | 'linux' = 'windows') {
  await page.setViewportSize({ width: 1296, height: 900 })
  await page.addInitScript(tauriMockInit, {
    assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: platform === 'mac' ? 'mac' as const : 'windows' as const,
    mlx: { installedVideos: ['wan21-t2v-1.3b', 'wan22-ti2v-5b-q8'] },
    invokeOverrides: { mlx_mesh3d_status: { installed: true, running: false, models: [] } },
  })
  if (platform === 'linux') {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64', configurable: true })
      Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)', configurable: true })
    })
  }
  await seedOnboardingDone(page)
  await routeCloud(page, { license: 'active', access: true, mediaLive: true, extraCatalogModels: CATALOG, characterHub: true })
  await page.goto('/')
}

async function openCloudCreate(page: Page, platform?: 'mac' | 'windows' | 'linux') {
  await open(page, platform)
  await signInViaGate(page)
  await expect(cloudSwitch(page)).toBeChecked({ timeout: 20_000 })
  await page.getByRole('button', { name: /^Create$/ }).first().click()
}

/** Drops a file on `on`. Answers how the page marked the drag and whether it
 *  took the drop: left alone, the browser would open the file. */
async function drop(on: Locator, file: typeof PICTURE): Promise<{ marked: boolean; taken: boolean }> {
  return on.evaluate((el, f) => {
    const data = new DataTransfer()
    data.items.add(new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name, { type: f.type }))
    const event = (kind: string) => new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true })
    el.dispatchEvent(event('dragover'))
    const marked = !!document.querySelector('[data-file-over]')
    return { marked, taken: !el.dispatchEvent(event('drop')) }
  }, { name: file.name, type: file.type, b64: file.bytes.toString('base64') })
}

test('Animate: the whole stage takes a picture, and another one on top of it', async ({ page }) => {
  await openCloudCreate(page)
  await page.getByRole('radio', { name: /^Animate/ }).first().click()
  const stage = page.locator('[data-file-drop]').filter({ hasText: 'Drop an image to animate' }).first()
  // Beside the dashed field, where a file used to be lost.
  expect(await drop(stage, PICTURE)).toEqual({ marked: true, taken: true })
  const source = page.getByRole('img', { name: 'source' }).first()
  await expect(source).toBeVisible()
  const before = await source.getAttribute('src')

  const other = { name: 'clip.jpg', type: 'image/jpeg', bytes: Buffer.from(await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 40; c.height = 30
    return c.toDataURL('image/jpeg').split(',')[1]
  }), 'base64') }
  expect((await drop(page.getByTestId('fit-stage'), other)).taken).toBe(true)
  await expect(source).not.toHaveAttribute('src', before!)

  // A video is not a picture: it says so and the picture stays.
  const kept = await source.getAttribute('src')
  await drop(page.getByTestId('fit-stage'), VIDEO)
  await expect(page.getByText('This place takes a picture (PNG, JPG or WebP).')).toBeVisible()
  await expect(source).toHaveAttribute('src', kept!)
})

test('Swap and Motion: the original video and the photo of the new person', async ({ page }) => {
  await openCloudCreate(page)
  await openCharacterAction(page, 'Swap Character')
  expect(await drop(page.getByRole('button', { name: 'Add the original video' }).first(), VIDEO)).toEqual({ marked: true, taken: true })
  await expect(page.locator('[data-hub-clip]')).toContainText('room.mp4')
  // The picture falls on the line of the video and still finds the photo.
  const person = page.locator('[data-swap-figure="1"]')
  expect((await drop(page.locator('[data-swap-frame]').first(), PICTURE)).taken).toBe(true)
  await expect(person).toContainText('Photo')

  // Motion, without the clip Swap handed on.
  await page.getByRole('radio', { name: 'Motion Control', exact: true }).click()
  await page.locator('[data-hub-clip]').getByRole('button', { name: 'Remove the video' }).click()
  await expect(page.locator('[data-hub-clip]')).toHaveCount(0)
  expect((await drop(page.locator('[data-hub-step="panel"]'), VIDEO)).taken).toBe(true)
  await expect(page.locator('[data-hub-clip]')).toContainText('room.mp4')
})

test('Swap: a first frame nothing here can read says so and leads to another video', async ({ page }) => {
  await openCloudCreate(page)
  await openCharacterAction(page, 'Swap Character')
  const line = page.getByRole('button', { name: 'Add the original video' }).first()
  await drop(line, { ...VIDEO, name: 'odd.mp4', bytes: readFileSync(`${import.meta.dirname}/fixtures/scene-not-decodable.mp4`) })
  const failed = page.locator('[data-swap-frame="failed"]')
  await expect(failed).toContainText('could not be read on this computer', { timeout: 20_000 })
  await failed.getByRole('button', { name: 'Use another video' }).click()
  await expect(line).toBeVisible()
  await drop(line, VIDEO)
  await expect(page.locator('[data-swap-frame="picker"]')).toBeVisible({ timeout: 20_000 })
})

test('the prompt window of Scene takes the video too', async ({ page }) => {
  await openCloudCreate(page)
  await page.getByRole('radio', { name: /^Scene to Video/ }).click()
  expect((await drop(page.locator('[data-prompt-window] textarea').first(), VIDEO)).taken).toBe(true)
  await expect(page.locator('[data-scene-previews] figcaption').first()).toHaveText('Scene · 5.0 s · 16:9')
})

test('3D: a video', async ({ page }) => {
  await open(page, 'mac')
  await page.getByRole('button', { name: /^Create$/ }).first().click()
  await page.getByRole('radio', { name: /3D/ }).first().click()
  await page.getByRole('radio', { name: 'From video', exact: true }).click()
  expect((await drop(page.getByTestId('three-d-video-pick'), VIDEO)).taken).toBe(true)
  await expect(page.getByTestId('three-d-frames').locator('img')).toHaveCount(8, { timeout: 30_000 })
})

test('Extend on this computer: the clip', async ({ page }) => {
  await open(page, 'mac')
  await page.getByRole('button', { name: /^Create$/ }).first().click()
  await page.getByRole('radio', { name: 'Extend Video', exact: true }).click()
  const place = page.getByTestId('extend-clip')
  expect((await drop(place, VIDEO)).taken).toBe(true)
  await expect(place).toContainText('room.mp4', { timeout: 20_000 })

  // The large empty stage over it takes the clip as well (Ubuntu, 01.01.2027).
  await place.getByRole('button', { name: 'Clear' }).click()
  await expect(place).not.toContainText('room.mp4')
  expect(await drop(page.getByText('Get started'), VIDEO)).toEqual({ marked: true, taken: true })
  await expect(place).toContainText('room.mp4', { timeout: 20_000 })
})

test('the profile picture in Settings', async ({ page }) => {
  await open(page)
  await page.getByRole('button', { name: /^Settings$/ }).first().click()
  const place = page.locator('[data-file-drop="as-picked"]').first()
  await expect(place).toBeAttached()
  expect((await drop(place, PICTURE)).taken).toBe(true)
  await expect(place.locator('img')).toHaveAttribute('src', /^data:image\/png/)
})

test('a window on top of Create keeps the drop from what lies under it', async ({ page }) => {
  await openCloudCreate(page)
  await page.getByRole('radio', { name: /^Scene to Video/ }).click()
  await expect(page.locator('[data-scene-empty]')).toBeVisible()
  await page.locator('[data-scene-stage]').evaluate((el) => {
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.id = 'on-top'
    el.append(dialog)
  })
  expect(await drop(page.locator('#on-top'), VIDEO)).toEqual({ marked: false, taken: true })
  await expect(page.locator('[data-scene-empty]')).toBeVisible()
})

test('a file dropped beside every place is refused, LU stays', async ({ page }) => {
  await openCloudCreate(page)
  expect(await drop(page.getByRole('button', { name: /^Settings$/ }).first(), VIDEO)).toEqual({ marked: false, taken: true })
  // Text is not a file: a text field keeps its own drop.
  const left = await page.locator('textarea').first().evaluate((el) => {
    const data = new DataTransfer()
    data.setData('text/plain', 'hello')
    return el.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }))
  })
  expect(left).toBe(true)
})

test('a real drop of the browser, with a file from the disk', async ({ page }) => {
  await openCloudCreate(page)
  await page.getByRole('radio', { name: /^Scene to Video/ }).click()
  const url = page.url()
  const give = async (on: Locator) => {
    const box = (await on.boundingBox())!
    const cdp = await page.context().newCDPSession(page)
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2, data: { items: [], files: [`${import.meta.dirname}/fixtures/scene-room.mp4`], dragOperationsMask: 1 } }
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, ...at })
  }
  // Beside every place: nothing opens.
  await give(page.getByRole('button', { name: /^Settings$/ }).first())
  await page.waitForTimeout(500)
  expect(page.url()).toBe(url)
  await give(page.locator('[data-prompt-window]'))
  await expect(page.locator('[data-scene-previews] figcaption').first()).toHaveText('Scene · 5.0 s · 16:9')
})

// ── Linux ──────────────────────────────────────────────────────────────────

/** A drop of the browser itself, from outside, with the address of a file and
 *  without the file. */
async function dropAddress(page: Page, on: Locator, address: string) {
  const box = (await on.boundingBox())!
  const cdp = await page.context().newCDPSession(page)
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2, data: { items: [{ mimeType: 'text/uri-list', data: address }], dragOperationsMask: 1 } }
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, ...at })
}

/** The app's side: it knows the files GTK named. */
async function appKnows(page: Page, files: { name: string; bytes: Buffer }[]) {
  await page.evaluate((list) => {
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a?: Record<string, number>) => Promise<unknown> }; __asked: string[] }
    const invoke = w.__TAURI_INTERNALS__.invoke
    w.__asked = []
    w.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (!command.startsWith('dropped_file')) return invoke(command, args)
      w.__asked.push(command)
      if (command === 'dropped_files') return { id: 7, files: list.map((f) => ({ name: f.name, size: atob(f.b64).length })) }
      if (command === 'dropped_files_done') return null
      const all = Uint8Array.from(atob(list[args!.index].b64), (c) => c.charCodeAt(0))
      // In small parts, so putting them together counts.
      return all.slice(args!.offset, args!.offset + 7000).buffer
    }
  }, files.map((f) => ({ name: f.name, b64: f.bytes.toString('base64') })))
}

test('Linux: a drop that brings no file gets it from the app, in Scene and in the chat', async ({ page }) => {
  await openCloudCreate(page, 'linux')
  await page.getByRole('radio', { name: /^Scene to Video/ }).click()
  await appKnows(page, [{ name: 'room.mp4', bytes: CLIP }])
  await dropAddress(page, page.locator('[data-scene-empty]'), 'file:///home/u/room.mp4')
  await expect(page.locator('[data-scene-previews] figcaption').first()).toHaveText('Scene · 5.0 s · 16:9')
  await expect.poll(() => page.evaluate(() => (window as unknown as { __asked: string[] }).__asked.at(-1))).toBe('dropped_files_done')

  await page.getByRole('button', { name: /^Chat$/ }).first().click()
  await appKnows(page, [{ name: 'face.png', bytes: PNG }])
  await dropAddress(page, page.locator('textarea').first(), 'file:///home/u/face.png')
  await expect(page.getByTestId('composer-file-input')).toBeAttached()
  await expect(page.getByAltText('face.png').or(page.getByText('face.png')).first()).toBeVisible()
})

test('Linux: a drop the app knows nothing of says so, and a link stays a link', async ({ page }) => {
  await openCloudCreate(page, 'linux')
  await page.getByRole('radio', { name: /^Scene to Video/ }).click()
  await appKnows(page, [])
  await dropAddress(page, page.locator('[data-scene-empty]'), 'file:///home/u/room.mp4')
  await expect(page.getByText('The dropped file did not reach LU. Click the place and pick it there.')).toBeVisible()
  await appKnows(page, [])
  await dropAddress(page, page.locator('[data-prompt-window] textarea').first(), 'https://example.com/')
  expect(await page.evaluate(() => (window as unknown as { __asked: string[] }).__asked)).toEqual([])
})
