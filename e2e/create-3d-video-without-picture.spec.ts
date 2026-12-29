import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'fs'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * A191 (discussion #421, LU 3.1.9 on Windows): "From video" in 3D said "The
 * video has no picture yet" for ever. The window decoded the sound of the MP4
 * and not its picture. The fixture is such a clip for every browser: MPEG-4
 * Part 2 with Opus sound. The desktop app reads the frames instead; its answer
 * is a stand-in here, the real readers are tested in Rust
 * (video_last_frame.rs, video_clip_av.rs).
 */
const CLIP = `${import.meta.dirname}/fixtures/picture-not-decodable.mp4`

async function open3d(page: Page, answer: string) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: DEFAULT_ASSISTANT_REPLY,
    modelName: DEFAULT_MODEL_NAME,
    platform: 'mac' as const,
    invokeOverrides: { mlx_mesh3d_status: { installed: true, running: false, models: [] } },
  })
  await page.addInitScript((reply) => {
    type Invoke = (command: string, args?: unknown, options?: { headers?: Record<string, string> }) => Promise<unknown>
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke }; __asked: unknown[] }
    const invoke = w.__TAURI_INTERNALS__.invoke
    w.__asked = []
    w.__TAURI_INTERNALS__.invoke = async (command, args, options) => {
      if (command !== 'video_frames') return invoke(command, args, options)
      w.__asked.push([atob((args as { b64: string }).b64).length, options?.headers?.['x-lu-frames']])
      if (reply !== 'frames' && w.__asked.length === 1) throw reply
      const parts: Uint8Array[] = []
      for (let i = 0; i < 8; i++) {
        const c = document.createElement('canvas')
        c.width = 160
        c.height = 90
        const g = c.getContext('2d')!
        g.fillStyle = `hsl(${i * 45} 80% 50%)`
        g.fillRect(0, 0, 160, 90)
        const png = new Uint8Array(await (await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'))).arrayBuffer())
        const size = new Uint8Array(4)
        new DataView(size.buffer).setUint32(0, png.length)
        parts.push(size, png)
      }
      return new Blob(parts as BlobPart[]).arrayBuffer()
    }
  }, answer)
  await seedOnboardingDone(page)
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).first().click()
  await page.getByRole('radio', { name: /3D/ }).first().click()
  await page.getByRole('radio', { name: 'From video', exact: true }).click()
  await page.getByTestId('three-d-video').locator('input[type=file]').setInputFiles(CLIP)
}

test('the window really loads this clip and has no picture of it', async ({ page }) => {
  await page.goto('/')
  const seen = await page.evaluate(async (b64) => {
    const v = document.createElement('video')
    v.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'video/mp4' }))
    await new Promise((resolve, reject) => { v.onloadeddata = resolve; v.onerror = () => reject(new Error(v.error?.message)) })
    return [v.videoWidth, v.videoHeight, v.duration > 0.5]
  }, readFileSync(CLIP).toString('base64'))
  expect(seen).toEqual([0, 0, true])
})

test('the frames come from the desktop app, and the picked ones are ready to use', async ({ page }) => {
  await open3d(page, 'frames')
  await expect(page.getByTestId('three-d-frames').locator('img')).toHaveCount(8)
  expect(await page.evaluate(() => (window as unknown as { __asked: unknown[] }).__asked)).toEqual([[readFileSync(CLIP).length, 'even:8']])
  await expect(page.getByText(/no picture yet/)).toHaveCount(0)
})

test('when nothing on the computer can read it, the message names a way out', async ({ page }) => {
  const said = 'LU cannot read the picture of this video on this computer. Convert it to an MP4 with H.264, or install ffmpeg, then pick it again.'
  await open3d(page, said)
  await expect(page.getByText(said)).toBeVisible()
  await expect(page.getByTestId('three-d-frames')).toHaveCount(0)
  await expect(page.getByTestId('three-d-video-pick')).not.toContainText('picture-not-decodable')

  // The next video that works takes the message away (the stand-in answers the second time).
  await page.getByTestId('three-d-video').locator('input[type=file]').setInputFiles(CLIP)
  await expect(page.getByTestId('three-d-frames').locator('img')).toHaveCount(8)
  await expect(page.getByTestId('three-d-video-pick')).toContainText('picture-not-decodable.mp4')
  await expect(page.getByText(said)).toHaveCount(0)
})
