import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { gradientPng } from './support/png'

/**
 * 3.1.4, Galerie und Komfort, as David sees it, light and dark:
 *  W15  folder order, "Uncategorized", Delete / Open file location /
 *       fullscreen in the large view
 *  W45  Edit from the gallery into Create, Edit
 *  W47  Translate text into Create, Edit with a prompt
 *  W50  from one picture to a trained character (tour)
 *  W70  the handbook in the empty chat and in Settings
 * Windows pin, Tauri mock, the gallery served by a stand-in ComfyUI.
 * LU_SHOTS=<folder> writes the screens.
 */
const SHOTS = process.env.LU_SHOTS
const PNG = gradientPng(768, 512)

const item = (id: string, prompt: string, extra: Record<string, unknown> = {}) => ({
  id, type: 'image', filename: `${id}.png`, subfolder: '', prompt, negativePrompt: '',
  model: 'juggernautXL_v9.safetensors', modelType: 'sdxl', seed: 7, steps: 20, cfgScale: 6, sampler: 'euler',
  scheduler: 'simple', width: 768, height: 512, batchSize: 1, createdAt: 1_764_000_000_000, ...extra,
})
const GALLERY = [
  item('g1', 'a lighthouse at dusk, oil painting', { folderId: 'f-trips' }),
  item('g2', 'a shop sign that reads OPEN DAILY'),
  item('g3', 'a red apple on a plate', { folderId: 'f-food' }),
  item('g4', 'a street poster with large text'),
]
const FOLDERS = [{ id: 'f-trips', name: 'Trips' }, { id: 'f-food', name: 'Food' }, { id: 'f-later', name: 'Later' }]

async function boot(page: Page, theme: 'light' | 'dark', gallery: unknown[] = GALLERY, extra: Record<string, unknown> = {}) {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(([t, g, f, x, png]) => {
    const s = JSON.parse(localStorage.getItem('chat-settings') || '{}')
    s.state.settings.theme = t
    localStorage.setItem('chat-settings', JSON.stringify(s))
    localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', gallery: g, galleryFolders: f, ...(x as object) }, version: 2 }))
    const w = window as unknown as { __CALLS__: Array<[string, unknown]>; __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown>) => Promise<unknown> } }
    w.__CALLS__ = []
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    // The dev page's CSP keeps fetch() from ComfyUI's port, which the packaged
    // app allows; Edit takes the picture with fetch, so the stand-in answers it
    // here (the thumbnails, plain <img>, come through page.route below).
    const realFetch = window.fetch.bind(window)
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input)
      if (/^http:\/\/(localhost|127\.0\.0\.1):8188\/view\?/.test(u)) return Promise.resolve(new Response(new Uint8Array(png as number[]), { status: 200, headers: { 'content-type': 'image/png' } }))
      return realFetch(input, init)
    }
    bridge.invoke = (command, args) => {
      if (command === 'reveal_comfy_output' || command === 'plugin:window|set_fullscreen' || command === 'plugin:opener|open_url' || command === 'open_external') {
        w.__CALLS__.push([command, args])
        return Promise.resolve(null)
      }
      // ComfyUI's /upload/image answers with the name in its input folder.
      if (command === 'comfy_upload_image') return Promise.resolve(JSON.stringify({ name: String(args.filename), subfolder: '', type: 'input' }))
      const url = String(args?.url ?? '')
      if (command === 'proxy_localhost_stream' && url.includes('/view?')) return Promise.resolve(png)
      if (command === 'proxy_localhost' && url.includes('/system_stats')) return Promise.resolve(JSON.stringify({ devices: [] }))
      return invoke(command, args)
    }
  }, [theme, gallery, FOLDERS, extra, [...PNG]] as const)
  await page.route('**/view?**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __CALLS__: Array<[string, unknown]> }).__CALLS__)

async function openGallery(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  await page.getByRole('button', { name: 'Open the gallery' }).click()
}
const tile = (page: Page, id: string) => page.locator(`[data-gallery-id="${id}"]`)

// The first spec of a run waits for Vite to build the app.
test.describe.configure({ timeout: 120_000 })

for (const theme of ['dark', 'light'] as const) {
  test.describe(theme, () => {
    test(`W15: Uncategorized and the folder order (${theme})`, async ({ page }) => {
      await boot(page, theme)
      await openGallery(page)
      const filter = page.getByRole('button', { name: 'Show folder' })
      await filter.click()
      await expect(page.getByRole('option', { name: 'Uncategorized (2)' })).toBeVisible()
      await shot(page, `w15-1-filter-${theme}`)
      await page.getByRole('option', { name: 'Uncategorized (2)' }).click()
      await expect(tile(page, 'g2')).toBeVisible()
      await expect(tile(page, 'g1')).toHaveCount(0)
      await shot(page, `w15-2-uncategorized-${theme}`)
      await page.getByRole('button', { name: 'Folders' }).click()
      await page.getByRole('button', { name: 'Move folder Later up' }).click()
      await page.getByRole('button', { name: 'Move folder Later up' }).click()
      await shot(page, `w15-3-ordner-reihenfolge-${theme}`)
      await page.getByRole('button', { name: 'Done' }).click()
      await filter.click()
      await expect(page.getByRole('option').nth(2)).toHaveText('Later (0)')
    })

    test(`W15: Uncategorized empty (${theme})`, async ({ page }) => {
      await boot(page, theme, GALLERY.map((g) => ({ ...g, folderId: 'f-trips' })))
      await openGallery(page)
      await page.getByRole('button', { name: 'Show folder' }).click()
      await page.getByRole('option', { name: 'Uncategorized (0)' }).click()
      await expect(page.getByText('Everything is in a folder.')).toBeVisible()
      await shot(page, `w15-4-uncategorized-leer-${theme}`)
    })

    test(`W15/W45/W47: the large view (${theme})`, async ({ page }) => {
      await boot(page, theme)
      await openGallery(page)
      await page.getByRole('radio', { name: 'Edit' }).first().click()
      await tile(page, 'g2').click()
      const view = page.locator('[data-testid="lightbox-image"]')
      await expect(view).toBeVisible()
      const box = page.getByTestId('lightbox')
      for (const name of ['Edit', 'Translate text', 'Move to folder', 'Open file location', 'Delete', 'Fullscreen', 'Close']) {
        await expect(box.getByRole('button', { name, exact: true })).toBeVisible()
      }
      await shot(page, `w15-5-grossansicht-${theme}`)

      await box.getByRole('button', { name: 'Open file location', exact: true }).click()
      await expect.poll(() => calls(page)).toContainEqual(['reveal_comfy_output', { filename: 'g2.png', subfolder: '' }])

      await box.getByRole('button', { name: 'Delete', exact: true }).click()
      await expect(page.getByTestId('lightbox-delete-confirm')).toContainText('Delete 1 item? Its file moves to the Recycle Bin.')
      await shot(page, `w15-6-loeschen-rueckfrage-${theme}`)
      await page.getByRole('button', { name: 'Cancel' }).click()

      await box.getByRole('button', { name: 'Fullscreen', exact: true }).click()
      await expect(box.getByRole('button', { name: 'Leave fullscreen' })).toBeVisible()
      await expect(box.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0)
      await shot(page, `w15-7-vollbild-${theme}`)
      await page.keyboard.press('Escape')
      await expect(box.getByRole('button', { name: 'Fullscreen', exact: true })).toBeVisible()

      await box.getByRole('button', { name: 'Translate text', exact: true }).click()
      await page.getByRole('button', { name: 'Translate into' }).click()
      await page.getByRole('option', { name: 'German' }).click()
      await shot(page, `w47-1-sprache-${theme}`)
      await page.getByRole('button', { name: 'Open in Edit' }).click()
      await expect(view).toHaveCount(0)
      await expect(page.getByRole('textbox', { name: /Describe/ }).first()).toHaveValue(/^Translate all text in the image into German\./)
      await expect(page.getByText(/Could not load the picture/)).toHaveCount(0)
      await shot(page, `w47-2-edit-mit-prompt-${theme}`)
    })

    test(`W45: Edit from the menu of a tile (${theme})`, async ({ page }) => {
      await boot(page, theme)
      await openGallery(page)
      await tile(page, 'g1').click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: 'Translate text…' })).toBeVisible()
      await shot(page, `w45-1-kachelmenue-${theme}`)
      await page.getByRole('menuitem', { name: 'Edit' }).click()
      await expect(page.getByRole('radio', { name: 'Edit' }).first()).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByText(/Could not load the picture/)).toHaveCount(0)
      await shot(page, `w45-2-in-edit-${theme}`)
    })

    test(`W50: from one picture to a character (${theme})`, async ({ page }) => {
      await boot(page, theme, GALLERY, { backend: 'cloud' })
      await page.goto('/')
      await page.getByRole('button', { name: /^Create$/ }).click()
      await page.getByRole('radio', { name: 'Character' }).first().click()
      // The empty Character area keeps its one button (David, 16.11.); the
      // tour stands where the photos are chosen.
      await page.getByRole('button', { name: 'Create a character' }).click()
      const link = page.getByRole('button', { name: 'Only one picture? From one picture to a trained character' })
      await expect(link).toBeVisible({ timeout: 15_000 })
      await shot(page, `w50-1-neue-figur-${theme}`)
      await link.click()
      await expect(page.getByTestId('character-tour')).toBeVisible()
      await shot(page, `w50-2-fuehrung-${theme}`)
      await page.getByRole('button', { name: 'Start with step 1' }).click()
      await expect(page.getByRole('radio', { name: 'Animate' }).first()).toHaveAttribute('aria-checked', 'true')
      await shot(page, `w50-3-animate-mit-prompt-${theme}`)
    })

    test(`W70: the handbook in the empty chat and in Settings (${theme})`, async ({ page }) => {
      await boot(page, theme)
      await page.goto('/')
      const link = page.getByTestId('chat-handbook')
      await expect(link).toBeVisible({ timeout: 15_000 })
      await shot(page, `w70-1-leerer-chat-${theme}`)
      await page.getByRole('button', { name: /^Settings$/ }).click()
      const section = page.getByRole('button', { name: /^Onboarding/ })
      await section.scrollIntoViewIfNeeded()
      await section.click()
      const open = page.getByRole('button', { name: 'Open handbook' })
      await open.scrollIntoViewIfNeeded()
      await expect(open).toBeVisible()
      await shot(page, `w70-2-einstellungen-${theme}`)
    })
  })
}
