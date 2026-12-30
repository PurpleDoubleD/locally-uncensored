import { test, expect, type Page } from '@playwright/test'
import { LORA, PNG, bootLocal, type Graph } from './support/character-local'
import { openCharacterHub } from './support/character-hub'

/**
 * The Character area in LOCAL mode on a Windows or Linux desktop (3.1.3,
 * David 19.11.2026: the area works on this computer in full). A stand-in
 * ComfyUI lists a Z-Image model, a local character LoRA (char_*), Wan 2.2
 * Animate and Wan 2.2 S2V with the nodes of their lanes, and records every
 * graph posted to /prompt. Each of the four actions is started for real
 * against it: Image (the LoRA), Swap (Wan 2.2 Animate, replace), Motion
 * (Animate with the pose) and Talk (S2V). The graphs are checked, not only
 * the text on the page. Nothing runs in the cloud.
 *
 * LU_SHOTS=<folder> writes the screens (dark and light) and the graphs there.
 */

const SHOTS = process.env.LU_SHOTS

const posted = (page: Page) => page.evaluate(() => (window as unknown as { __PROMPTS__: string[] }).__PROMPTS__.map((p) => (JSON.parse(p) as { prompt: unknown }).prompt)) as Promise<Graph[]>
const types = (g: Graph) => Object.values(g).map((n) => n.class_type)
const nodeOf = (g: Graph, t: string) => Object.entries(g).find(([, n]) => n.class_type === t)!
const createButton = (page: Page) => page.locator('[data-prompt-window]').getByRole('button', { name: /^Create/ })

async function shoot(page: Page, name: string) {
  if (!SHOTS) return
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.classList.toggle('dark', t === 'dark')
      document.documentElement.classList.toggle('light', t === 'light')
    }, theme)
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOTS}/lokal-${name}-${theme}.png` })
  }
  await page.evaluate(() => { document.documentElement.classList.add('dark'); document.documentElement.classList.remove('light') })
}

/** A short clip the WebView can decode, recorded from a canvas in the page:
 *  one figure walking from left to right. */
async function clip(page: Page, name: string) {
  const b64 = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 320; canvas.height = 180
    const ctx = canvas.getContext('2d')!
    const paint = (t: number) => {
      ctx.fillStyle = '#d8d4cc'; ctx.fillRect(0, 0, 320, 180)
      ctx.fillStyle = '#6b4f3a'; ctx.beginPath(); ctx.arc(120 + t * 4, 70, 28, 0, Math.PI * 2); ctx.fill()
    }
    paint(0)
    const rec = new MediaRecorder(canvas.captureStream(15), { mimeType: 'video/webm' })
    const parts: Blob[] = []
    rec.ondataavailable = (e) => parts.push(e.data)
    const done = new Promise<void>((r) => { rec.onstop = () => r() })
    rec.start()
    for (let i = 0; i < 12; i++) { paint(i); await new Promise((r) => setTimeout(r, 60)) }
    rec.stop()
    await done
    const bytes = new Uint8Array(await new Blob(parts, { type: 'video/webm' }).arrayBuffer())
    let bin = ''
    for (const x of bytes) bin += String.fromCharCode(x)
    return btoa(bin)
  })
  return { name, mimeType: 'video/webm', buffer: Buffer.from(b64, 'base64') }
}

/** One second of silence as a WAV. */
function wav(): Buffer {
  const rate = 16000, n = rate
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  return b
}

async function savePhotoCharacter(page: Page, name: string, copies: number) {
  await page.locator('[data-hub-new]').click()
  await page.locator('input[aria-label="Photos or a LoRA file"]').setInputFiles(
    Array.from({ length: copies }, (_, i) => ({ name: `${name}-${i + 1}.png`, mimeType: 'image/png', buffer: PNG })),
  )
  await page.locator('[data-hub-new-name]').fill(name)
  await page.getByRole('button', { name: `Save ${name}`, exact: true }).click()
  await expect(page.locator('[data-hub-character^="saved:"]', { hasText: name })).toHaveAttribute('aria-selected', 'true')
}

/** Is the element really on top at its middle (not covered, not cut off)? */
async function clickable(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((el) => {
    const r = el.getBoundingClientRect()
    if (r.width < 4 || r.height < 4) return false
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return !!hit && (hit === el || el.contains(hit))
  })
}

test('local mode, Windows: the old local character is there, Image, Motion and Talk start on this computer, Swap is LU Cloud', async ({ page }) => {
  test.setTimeout(120_000)
  await bootLocal(page)
  await openCharacterHub(page)
  // The char_* LoRA of this machine is a character of the area, as before.
  const opa = page.locator(`[data-hub-character="local:${LORA}"]`)
  await expect(opa).toBeVisible({ timeout: 15_000 })
  await savePhotoCharacter(page, 'Sam', 6)

  // Swap is a cloud action in 3.1.3: its local runs did not give a good picture.
  await expect(page.locator('[data-hub-action="swap"]')).toHaveAttribute('aria-label', /runs on LU Cloud/)
  // Every other action is local here: no "runs on LU Cloud".
  for (const a of ['image', 'motion', 'talk']) {
    const btn = page.locator(`[data-hub-action="${a}"]`)
    await expect(btn).toBeVisible()
    await expect(btn).not.toHaveAttribute('aria-label', /runs on LU Cloud/)
    expect(await clickable(page, `[data-hub-action="${a}"]`)).toBe(true)
  }

  // ── Image with the LoRA character ──
  await opa.click()
  await page.locator('[data-prompt-window] textarea').fill('opa at the beach')
  await createButton(page).click()
  await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(1)
  {
    const g = (await posted(page))[0]
    expect(Object.values(g).some((n) => n.class_type.startsWith('LoraLoader') && n.inputs.lora_name === LORA)).toBe(true)
  }
  await shoot(page, 'a-image')

  await page.locator('[data-hub-character^="saved:"]', { hasText: 'Sam' }).click()

  // ── Motion: Sam copies the moves of the clip ──
  await page.locator('[data-hub-action="motion"]').click()
  await expect(page.locator('[data-motion-controls]')).toBeVisible()
  await expect(page.locator('[data-portrait-line]')).toContainText('Sam', { timeout: 15_000 })
  // Wan 2.2 Animate wants both at one size (GitHub #453): LU fits the picture,
  // and the switch for it stands between the two. Off, the line says why.
  const size = page.getByRole('switch', { name: /size of the character/ })
  await size.scrollIntoViewIfNeeded()
  expect(await clickable(page, '[data-testid="motion-fit"] [role="switch"]')).toBe(true)
  await size.click()
  await expect(page.getByTestId('motion-size-note')).toBeVisible()
  await shoot(page, 'b-motion-aus')
  await size.click()
  await expect(page.getByTestId('motion-size-note')).toHaveCount(0)
  await shoot(page, 'b-motion-leer')
  await page.locator('input[type=file][accept^="video"]').first().setInputFiles(await clip(page, 'walk.webm'))
  await expect(page.locator('[data-hub-clip]')).toBeVisible()
  await shoot(page, 'b-motion')
  await createButton(page).click()
  // First the measuring run, then the clip with the fitted picture.
  await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(3)
  {
    const [, measuring, g] = await posted(page)
    expect(types(measuring)).toEqual(expect.arrayContaining(['DWPreprocessor', 'PreviewAny']))
    expect(types(measuring)).not.toContain('KSampler')
    const uploads = await page.evaluate(() => (window as unknown as { __UPLOADS__: string[] }).__UPLOADS__)
    expect(uploads).toContain('lu-motion-character.png')
    expect(nodeOf(g, 'LoadImage')[1].inputs.image).toBe('lu-motion-character.png')
    const [, cond] = nodeOf(g, 'WanAnimateToVideo')
    expect(cond.inputs.pose_video).toBeTruthy()
    expect(cond.inputs.face_video).toBeTruthy()
    expect(cond.inputs.background_video).toBeUndefined()
  }
  await expect(page.getByTestId('run-note')).toContainText('Your character was made smaller to match the person in the video.')
  await shoot(page, 'c-motion')

  // ── Talk: Sam says a line ──
  await page.locator('[data-hub-action="talk"]').click()
  await expect(page.locator('[data-talk-controls]')).toBeVisible()
  await page.locator('[data-talk-controls] input[type=file][accept^="audio"]').first().setInputFiles({ name: 'line.wav', mimeType: 'audio/wav', buffer: wav() })
  await createButton(page).click()
  await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(4)
  expect(types((await posted(page))[3])).toContain('WanSoundImageToVideo')
  await shoot(page, 'd-talk')
})
