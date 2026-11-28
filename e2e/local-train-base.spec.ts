import { test, expect } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openCharacterAction, openCharacterTraining, openTrainMore } from './support/character-hub'

/**
 * GH #210 (31.10.2026, Linux, 3.0.8): on Train new the model chip still listed
 * every image model, and a tester picked Qwen-Image 2.1 as the training model.
 * Since 3.1.4 the chip on Train new is the base picker (lib/train-bases.ts):
 * it opens on Z-Image whatever image model is picked, and its list holds the
 * bases, not the image models. Use character gets the image picker back.
 * Since 3.1.3 the chip stands under More options of a trainer that is set up.
 * LU_SHOTS=<folder> writes the screenshot there.
 */
const SHOTS = process.env.LU_SHOTS

test('Windows, Train new: the chip is the base picker on Z-Image, Use character keeps the image picker', async ({ page }) => {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(() => {
    const bridge = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> }
    }).__TAURI_INTERNALS__
    const invoke = bridge.invoke
    bridge.invoke = async (cmd: string, args: unknown) => {
      if (cmd === 'character_trainer_status') return {
        envReady: true, basesReady: true, dit: null, textEncoder: null, vae: null,
        root: 'C:\\test-trainer', install: { status: 'idle', logs: [] },
      }
      return invoke(cmd, args)
    }
    if (!localStorage.getItem('create-store')) {
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: 'qwen_image_2.1_fp8.safetensors' }, version: 2 }))
    }
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  await openCharacterTraining(page)

  await openTrainMore(page)
  const chip = page.getByRole('button', { name: 'Base model to train for' })
  await expect(chip).toHaveText('Z-Image')
  await chip.click()
  await expect(page.getByRole('listbox')).not.toContainText('qwen_image_2.1_fp8')
  await page.keyboard.press('Escape')
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/p8-b210-1-train-chip.png` })

  // Out of the training page: back to photos and name, back to the stage.
  await page.locator('[data-hub-back]').click()
  await page.locator('[data-hub-back]').click()
  await openCharacterAction(page, 'Character Studio')
  await expect(page.getByTestId('train-base-picker')).toHaveCount(0)
})
