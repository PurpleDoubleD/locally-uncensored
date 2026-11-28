import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { appModules } from './support/ui'

/**
 * A84 (3.1.4): a download that continues says so in the tray, with what was
 * there already, and a dropped line says that LU goes on by itself. The bar,
 * the bytes, the speed and the time left stay as they are.
 *
 *   1. A model file LU fetches itself (GGUF, Create, ComfyUI): resumed.
 *   2. The same file while the line is gone: resuming on its own.
 *   3. An MLX pack through the hub (Krea 2): resuming, 11.8 GB already here.
 *
 * Every state in LU Light and LU Dark. LU_SHOTS=<folder> writes the screenshots.
 */

const SHOTS = process.env.LU_SHOTS
const GB = 1024 ** 3
const THEMES = ['light', 'dark'] as const
type Theme = typeof THEMES[number]
const FILE = 'Qwen3.5-9B-Q4_K_M.gguf'

type Row = Record<string, unknown>

async function boot(page: Page, theme: Theme, opts: { rows?: Record<string, Row>; mlx?: Row }) {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'mac' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(({ theme, rows, mlx }) => {
    localStorage.setItem('chat-settings', JSON.stringify({ state: { settings: { onboardingDone: true, appMode: 'local', theme }, _version: 10 }, version: 10 }))
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown>) => Promise<unknown> } }
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    bridge.invoke = (command, args) => {
      if (command === 'download_progress' && rows) return Promise.resolve(rows)
      if (command === 'mlx_image_install_status' && mlx) return Promise.resolve(mlx)
      return invoke(command, args)
    }
  }, { theme, rows: opts.rows ?? null, mlx: opts.mlx ?? null })
  await page.goto('/')
  if (opts.rows) {
    // A download the app runs since before this page: the tray polls it.
    await appModules(page, ['/src/stores/downloadStore.ts'])
    await page.waitForFunction(() => Boolean((window as unknown as { __APP__?: Record<string, unknown> }).__APP__?.['/src/stores/downloadStore.ts']))
    await page.evaluate(() => {
      const m = (window as unknown as { __APP__: Record<string, { useDownloadStore: { getState: () => { startPolling: () => void } } }> }).__APP__['/src/stores/downloadStore.ts']
      m.useDownloadStore.getState().startPolling()
    })
  }
}

async function openTray(page: Page, row: string) {
  const tray = page.getByRole('banner').getByTitle('Downloads')
  await expect(tray).toBeVisible({ timeout: 20_000 })
  for (let i = 0; i < 5 && !(await page.locator(row).first().isVisible()); i++) {
    await tray.click()
    await page.waitForTimeout(400)
  }
  await expect(page.locator(row).first()).toBeVisible({ timeout: 10_000 })
}

const shot = async (page: Page, name: string, theme: Theme) => {
  if (!SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${SHOTS}/${name}-${theme === 'light' ? 'hell' : 'dunkel'}.png`, clip: { x: 760, y: 0, width: 520, height: 420 } })
}

for (const theme of THEMES) {
  test.describe(`A84 download resume, LU ${theme === 'light' ? 'Light' : 'Dark'}`, () => {
    test(`a resumed file says what was already here (${theme})`, async ({ page }) => {
      await boot(page, theme, {
        rows: { [FILE]: { progress: 3.4 * GB, total: 5.6 * GB, speed: 0.8 * 1024 * 1024, filename: FILE, status: 'downloading', dest: `/m/${FILE}`, resumedFrom: 3.1 * GB } },
      })
      await openTray(page, '[data-download-resume]')
      await expect(page.locator('[data-download-resume]')).toHaveText('Resuming: 3.1 GB were already here.')
      await shot(page, 'a84-1-datei-fortgesetzt', theme)
    })

    test(`a dropped line resumes on its own (${theme})`, async ({ page }) => {
      await boot(page, theme, {
        rows: { [FILE]: { progress: 3.4 * GB, total: 5.6 * GB, speed: 0, filename: FILE, status: 'connecting', dest: `/m/${FILE}`, resumedFrom: 3.1 * GB, reconnecting: true } },
      })
      await openTray(page, '[data-download-resume]')
      await expect(page.locator('[data-download-resume]')).toHaveText('Connection lost. Resuming at 3.4 GB on its own.')
      await shot(page, 'a84-2-leitung-weg', theme)
    })

    test(`an MLX pack through the hub says it resumes (${theme})`, async ({ page }) => {
      await boot(page, theme, {
        mlx: {
          status: 'installing',
          logs: ['resuming: 11.8 GB of 23.9 GB already here'],
          download_progress: 12.3 * GB,
          download_total: 23.9 * GB,
          download_speed: 0.9 * 1024 * 1024,
          resumed_bytes: 11.8 * GB,
          error: null,
        },
      })
      await openTray(page, '[data-mlx-resume]')
      await expect(page.locator('[data-mlx-resume]')).toHaveText('Resuming: 11.8 GB were already here.')
      await expect(page.locator('[data-mlx-install="image-model"]')).toContainText('12.3 GB / 23.9 GB')
      await shot(page, 'a84-3-mlx-paket-fortgesetzt', theme)
    })

    test(`COUNTER-CHECK: a download that starts empty has no line (${theme})`, async ({ page }) => {
      await boot(page, theme, {
        rows: { [FILE]: { progress: 0.4 * GB, total: 5.6 * GB, speed: 0.8 * 1024 * 1024, filename: FILE, status: 'downloading', dest: `/m/${FILE}` } },
      })
      const tray = page.getByRole('banner').getByTitle('Downloads')
      await expect(tray).toBeVisible({ timeout: 20_000 })
      await tray.click()
      await expect(page.getByText(/5\.6 GB/).first()).toBeVisible({ timeout: 10_000 })
      await expect(page.locator('[data-download-resume]')).toHaveCount(0)
    })
  })
}
