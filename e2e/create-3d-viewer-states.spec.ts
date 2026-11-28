import { test, expect, type Page, type Route } from '@playwright/test'
import { readFileSync } from 'fs'
import path from 'path'
import { tauriMockInit, DEFAULT_MODEL_NAME, DEFAULT_ASSISTANT_REPLY } from './support/tauri-mock'
import { routeCloud, seedOnboardingDone, cloudSwitch, signInViaGate } from './support/cloud-mock'
import { cubeGlb } from '../src/lib/three/glb-build'

/**
 * 3.1.4: a cloud 3D result opened from the gallery, in every state the view
 * can be in. The gallery keeps the signed link of the run, which the server
 * signs for one hour; this test serves that old link as the storage does
 * after the hour (400) and checks that the view asks the job for a fresh one
 * instead of saying "expired". "Expired" is only what the server says is
 * gone; no network is "try again" with the download; a signed-out account
 * is "sign in".
 *
 * LU_3D_GLB names another model to show (the default is a small cube),
 * LU_3D_SHOTS a folder for a picture of every state.
 */
const SHOTS = process.env.LU_3D_SHOTS ?? ''
const GLB = process.env.LU_3D_GLB ? readFileSync(process.env.LU_3D_GLB) : Buffer.from(cubeGlb())
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS' }
const JOB = 'job-3d-old'
const OLD = `https://lu-labs.ai/e2e/model.glb?sig=old`

type Server = { job: 'ok' | 'gone' | 'signed-out' | 'down'; storage: 'ok' | 'down'; gets: number; fresh: number }

const item = {
  id: JOB, type: '3d', filename: 'model.glb', subfolder: '', prompt: 'a clay teapot', negativePrompt: '', model: 'tripo-p2-text', modelType: 'unknown',
  seed: 7, steps: 0, cfgScale: 0, sampler: '', scheduler: '', width: 0, height: 0, batchSize: 1, createdAt: 1_764_000_000_000,
  remoteUrl: OLD, jobId: JOB, intent: '3d',
}

async function boot(page: Page, server: Server, theme: 'dark' | 'light') {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME })
  await seedOnboardingDone(page)
  await routeCloud(page, { license: 'active', access: true, mediaLive: true, studioCatalog: true })
  await page.addInitScript((g) => {
    if (!localStorage.getItem('create-store')) localStorage.setItem('create-store', JSON.stringify({ state: { gallery: [g] }, version: 2 }))
  }, item)
  const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, headers: CORS, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('https://lu-labs.ai/**', async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS })
    const url = new URL(req.url())
    if (url.pathname === `/api/jobs/${JOB}`) {
      server.gets++
      if (server.job === 'down') return route.abort('internetdisconnected')
      if (server.job === 'signed-out') return json(route, 401, { error: 'Not signed in' })
      const now = new Date().toISOString()
      server.fresh++
      return json(route, 200, { job: { id: JOB, kind: '3d', model: 'tripo-p2-text', provider: 'upstream', status: 'succeeded', result_url: server.job === 'gone' ? null : `https://lu-labs.ai/e2e/model.glb?sig=${server.fresh}`, attestation: null, cost_units: 0, created_at: now, completed_at: now, error: null } })
    }
    if (url.pathname === '/e2e/model.glb') {
      if (server.storage === 'down') return route.abort('connectionfailed')
      // The storage after the hour: the old signature is refused.
      if (url.searchParams.get('sig') === 'old') return json(route, 400, { error: 'InvalidJWT', message: '"exp" claim timestamp check failed' })
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'model/gltf-binary', 'cache-control': 'no-store' }, body: GLB })
    }
    return route.fallback()
  })
  await page.goto('/')
  await expect(cloudSwitch(page)).toBeVisible({ timeout: 20_000 })
  await signInViaGate(page)
  await expect(cloudSwitch(page)).toBeChecked({ timeout: 20_000 })
  await page.evaluate((t) => {
    document.documentElement.classList.toggle('dark', t === 'dark')
    document.documentElement.classList.toggle('light', t === 'light')
  }, theme)
  await page.addStyleTag({ content: 'main [role="alert"]:not([data-testid^="character-"]){display:none !important}' })
  await page.getByRole('banner').getByRole('button', { name: 'Create', exact: true }).click()
  const notice = page.getByText('Do not show again')
  if (await notice.isVisible().catch(() => false)) await notice.click()
  await page.getByRole('button', { name: 'Open the gallery' }).click()
  await page.getByTestId('thumb-3d').first().click()
}

const viewer = (page: Page) => page.getByTestId('model-viewer').first()
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `desktop-${name}.png`) })
}

test.use({ viewport: { width: 1280, height: 860 } })

for (const theme of ['dark', 'light'] as const) {
  test.describe(`3D view on the desktop, ${theme}`, () => {
    test('an old link: a fresh one from the job, the model opens in the large view, its looks, the tile', async ({ page }) => {
      test.setTimeout(120_000)
      const server: Server = { job: 'ok', storage: 'ok', gets: 0, fresh: 0 }
      await boot(page, server, theme)
      await expect(viewer(page)).toHaveAttribute('data-phase', 'ready', { timeout: 60_000 })
      expect(server.gets).toBeGreaterThan(0)
      await expect(viewer(page).getByTestId('model-viewer-facts')).toContainText('triangle')
      await page.waitForTimeout(800)
      await shot(page, `${theme}-large`)
      await viewer(page).getByTestId('mv-look-clay').click()
      await viewer(page).getByTestId('mv-backdrop').click()
      await page.waitForTimeout(500)
      await shot(page, `${theme}-large-clay-light-backdrop`)
      // The gallery tile got its still from the first good view.
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('model-viewer')).toHaveCount(0)
      await expect(page.getByTestId('thumb-3d').first()).toBeVisible()
      await shot(page, `${theme}-gallery`)
    })

    test('gone for good: "no longer stored", the download is the only way', async ({ page }) => {
      const server: Server = { job: 'gone', storage: 'ok', gets: 0, fresh: 0 }
      await boot(page, server, theme)
      await expect(viewer(page).getByTestId('model-viewer-state')).toHaveText('This model is no longer stored. It may have expired.', { timeout: 30_000 })
      await expect(viewer(page).getByTestId('mv-try-again')).toHaveCount(0)
      await shot(page, `${theme}-gone`)
    })

    test('signed out: "sign in", never "expired"', async ({ page }) => {
      const server: Server = { job: 'signed-out', storage: 'ok', gets: 0, fresh: 0 }
      await boot(page, server, theme)
      await expect(viewer(page).getByTestId('model-viewer-state')).toHaveText('Sign in to LU Cloud again to open this model.', { timeout: 30_000 })
      await shot(page, `${theme}-signed-out`)
    })

    test('no network: try again opens it once the network is back', async ({ page }) => {
      test.setTimeout(120_000)
      const server: Server = { job: 'down', storage: 'ok', gets: 0, fresh: 0 }
      await boot(page, server, theme)
      const state = viewer(page).getByTestId('model-viewer-state')
      await expect(state).toHaveText('The model could not be fetched right now.', { timeout: 30_000 })
      await expect(viewer(page).getByTestId('mv-download-again')).toBeVisible()
      await shot(page, `${theme}-unreachable`)
      server.job = 'ok'
      await viewer(page).getByTestId('mv-try-again').click()
      await expect(viewer(page)).toHaveAttribute('data-phase', 'ready', { timeout: 60_000 })
    })
  })
}
