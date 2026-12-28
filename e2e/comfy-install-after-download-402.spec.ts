import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'

/**
 * GH #402: what the ComfyUI install card says after the last download.
 *
 * The reporter's card stood at "121.1 MB / 121.1 MB" with 83.8 KB/s after 26
 * minutes. The downloads were in, the speed only kept falling. The card now
 * names the package pip unpacks and counts them. The backend answers here are
 * the mock's; the real pip run is in nachweise/400/issue-402.md.
 *
 * Run: npx playwright test e2e/comfy-install-after-download-402.spec.ts --project=chromium
 */
type Status = Record<string, unknown>

async function startInstall(page: Page, status: Status): Promise<void> {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME })
  await page.addInitScript((first) => {
    type Bridge = { invoke: (command: string, args?: unknown) => Promise<unknown> }
    const w = window as unknown as { __TAURI_INTERNALS__: Bridge; __COMFY_STATUS__: unknown }
    const invoke = w.__TAURI_INTERNALS__.invoke
    w.__COMFY_STATUS__ = first
    w.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command === 'python_check') return Promise.resolve({ available: true, path: '/usr/bin/python3' })
      if (command === 'install_comfyui') return Promise.resolve({ status: 'installing' })
      if (command === 'install_comfyui_status') return Promise.resolve(w.__COMFY_STATUS__)
      return invoke(command, args)
    }
  }, status)
  await page.goto('/')
  await page.getByRole('button', { name: /Get Started/i }).click()
  await page.getByRole('button', { name: /Continue/i }).click()
  await page.getByRole('button', { name: /Install ComfyUI/i }).click()
}

const MB = 1024 * 1024
const WHEEL = 'Downloading comfyui_workflow_templates-0.11.111-py3-none-any.whl (60 MB)'

test('downloading shows bytes, speed and time left, unpacking shows the package and the count', async ({ page }, info) => {
  await startInstall(page, {
    status: 'installing', logs: [WHEEL],
    download_progress: 60 * MB, download_total: 120 * MB, download_speed: 2 * MB, install_line: '', install_done: 0, install_total: 0,
  })
  await expect(page.getByText('60.0 MB / 120.0 MB')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('2.0 MB/s')).toBeVisible()
  await expect(page.getByText(/ETA 0:30/)).toBeVisible()
  await expect(page.getByTestId('comfy-download-now')).toHaveText('Now: comfyui_workflow_templates (60 MB). More packages can follow, then the total grows.')
  await page.screenshot({ path: info.outputPath('downloading.png') })

  await page.evaluate((logs) => {
    Reflect.set(window, '__COMFY_STATUS__', {
      status: 'installing', logs, download_progress: 125829120, download_total: 125829120, download_speed: 0,
      install_line: 'Installing package 23 of 63: comfyui-workflow-templates', install_done: 22, install_total: 63,
    })
  }, [WHEEL, 'Installing collected packages: comfyui-workflow-templates, torch'])
  const step = page.getByTestId('comfy-unpack-line')
  await expect(step).toHaveText('Downloads are done. Installing package 23 of 63: comfyui-workflow-templates')
  await expect(page.getByText(/\/s$/)).toHaveCount(0)
  await expect(page.getByText('120.0 MB / 120.0 MB')).toHaveCount(0)
  await expect(page.getByText(/ETA/)).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('unpacking.png') })
})
