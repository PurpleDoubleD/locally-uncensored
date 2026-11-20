import { test, expect } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openCharacterAction, openCharacterTraining } from './support/character-hub'

/**
 * GH #210 (31.10.2026, Linux, 3.0.8): on Train new the model chip still listed
 * every image model, and a tester picked Qwen-Image 2.1 as the training model.
 * Since 3.1.4 the chip on Train new is the base picker (lib/train-bases.ts):
 * it opens on Z-Image whatever image model is picked, and its list holds the
 * bases, not the image models. Use character gets the image picker back.
 * LU_SHOTS=<folder> writes the screenshot there.
 */
const SHOTS = process.env.LU_SHOTS

test('Windows, Train new: the chip is the base picker on Z-Image, Use character keeps the image picker', async ({ page }) => {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(() => {
    if (!localStorage.getItem('create-store')) {
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: 'qwen_image_2.1_fp8.safetensors' }, version: 2 }))
    }
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  await openCharacterTraining(page)

  const chip = page.getByRole('button', { name: 'Base model to train for' })
  await expect(chip).toHaveText('Z-Image')
  await chip.click()
  await expect(page.getByRole('listbox')).not.toContainText('qwen_image_2.1_fp8')
  await page.keyboard.press('Escape')
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/p8-b210-1-train-chip.png` })

  await openCharacterAction(page, 'Character Studio')
  await expect(page.getByTestId('train-base-picker')).toHaveCount(0)
})
