import { test, expect, type Page } from '@playwright/test'
import { bootWithFakeComfy } from './support/fake-comfy'

/**
 * 3.1.0 P-P, C55 (phreaky_p, Discord 08.11.): two or three trained
 * characters in one picture. With one character the Image tab shows the note
 * as before and one link; "Add another character" opens the cast, each
 * character with a place and a prompt of its own.
 * LU_SHOTS=<folder> writes the screens.
 */
const SHOTS = process.env.LU_SHOTS
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/${name}.png` }) } }

const ZIMAGE = 'z_image_bf16.safetensors'
const CHARS = ['char_mira_zimage.safetensors', 'char_otto_zimage.safetensors', 'char_ines_zimage.safetensors']

test('C55: a cast of up to three characters, each with its place and prompt', async ({ page }) => {
  await bootWithFakeComfy(page, { checkpoints: [], unets: [ZIMAGE], clips: ['qwen_3_4b.safetensors'], loras: CHARS, imageModel: ZIMAGE })
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  await page.getByRole('radio', { name: 'Image', exact: true }).click()
  await page.getByRole('button', { name: 'Character', exact: true }).click()
  await page.getByRole('option', { name: /^mira/ }).click()
  await expect(page.getByTestId('character-note')).toContainText('goes into your prompt')
  const add = page.getByTestId('cast-add')
  await expect(add).toContainText('Add another character')
  await shot(page, 'P-P-1-ein-charakter')

  await add.click()
  await expect(page.getByTestId('cast-panel')).toBeVisible()
  await expect(page.getByTestId('character-note')).toHaveCount(0)
  await page.getByLabel('Prompt for mira').fill('red coat, laughing')
  await page.getByLabel(/^Prompt for (otto|ines)$/).fill('grey beard, reading a newspaper')
  await page.getByRole('textbox', { name: /prompt/i }).first().waitFor()
  await shot(page, 'P-P-2-zwei-charaktere')

  await page.getByTestId('cast-add').click()
  await expect(page.getByTestId('cast-row-2')).toBeVisible()
  await shot(page, 'P-P-3-drei-charaktere')

  // Two on one place: said, not run.
  await page.getByTestId('cast-row-2').getByRole('radio', { name: 'Left' }).click()
  await expect(page.getByTestId('cast-problem')).toContainText('own place')
  await shot(page, 'P-P-4-gleicher-platz')

  // Down to one: as before.
  await page.getByLabel(/^Remove (otto|ines) from the picture$/).first().click()
  await page.getByLabel(/^Remove (otto|ines) from the picture$/).first().click()
  await expect(page.getByTestId('cast-panel')).toHaveCount(0)
  await expect(page.getByTestId('character-note')).toContainText('goes into your prompt')
  await shot(page, 'P-P-5-wieder-eine-figur')
})
