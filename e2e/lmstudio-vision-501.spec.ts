import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, type TauriMockOptions } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { answerWorkspaceAsk, openNewChat } from './support/ui'

/**
 * GitHub #501: LM Studio lists Muse Glimmer with the type "vlm" and without
 * vision in the capabilities. LU asked neither field, so the agent was told
 * "the model answering in this chat cannot read pictures", and in plain chat
 * the picture was gone again with the second message.
 *
 * The listings have the shape of LM Studio's REST docs. No LM Studio runs here.
 *
 * Run: LU_E2E_PORT=5461 npx playwright test e2e/lmstudio-vision-501.spec.ts --project=chromium
 * Pictures: add LU_E2E_SHOT_DIR=/path/to/folder
 */

const MUSE = 'muse-glimmer-1.5-30b-uncensored'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PICTURE = { name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from(PNG, 'base64') }

const listings = (type: 'vlm' | 'llm') => ({
  '/api/v0/models': { object: 'list', data: [{ id: MUSE, object: 'model', type, publisher: 'lab', arch: 'muse', compatibility_type: 'gguf', quantization: 'Q4_K_M', state: 'loaded', max_context_length: 32768, capabilities: ['tool_use'] }] },
  '/api/v1/models': { models: [{ type: 'llm', publisher: 'lab', key: MUSE, display_name: 'Muse Glimmer', quantization: { name: 'Q4_K_M', bits_per_weight: 4 }, size_bytes: 1, params_string: '30B', loaded_instances: [{ id: MUSE, config: { context_length: 32768 } }], max_context_length: 32768, format: 'gguf', capabilities: { vision: false, trained_for_tool_use: true } }] },
})

const READ_TURNS: TauriMockOptions['agentTurns'] = [
  { toolCalls: [{ name: 'image_read', args: { path: 'photo.png' } }] },
  { text: 'I am through with the picture.' },
]

type W = { __E2E_CHAT_BODIES__?: string[]; __E2E_INVOKE_OVERRIDES__?: Record<string, unknown> }
const bodies = (page: Page) => page.evaluate(() => ((window as unknown as W).__E2E_CHAT_BODIES__ ?? []).slice())
const pictures = (body: string) => body.split('"image_url":{').length - 1

const shot = async (page: Page, name: string) => {
  if (process.env.LU_E2E_SHOT_DIR) await page.screenshot({ path: `${process.env.LU_E2E_SHOT_DIR}/${name}.png` })
}

async function boot(page: Page, opts: Partial<TauriMockOptions>) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'A small red dot.', modelName: MUSE, platform: 'windows', lmStudioModels: [MUSE], lmStudioLoaded: [MUSE], ...opts,
  } as TauriMockOptions)
  await seedOnboardingDone(page)
  await page.addInitScript((png) => {
    ;(window as unknown as W).__E2E_INVOKE_OVERRIDES__ = { fs_read_bytes: { base64: png, bytes: 70 } }
    window.localStorage.setItem('lu-providers', JSON.stringify({
      state: {
        hideBackendSelector: true,
        providers: {
          ollama: { id: 'ollama', name: 'Ollama', enabled: false, baseUrl: 'http://localhost:11434', apiKey: '', isLocal: true },
          openai: { id: 'openai', name: 'LM Studio', enabled: true, baseUrl: 'http://localhost:1234/v1', apiKey: '', isLocal: true, managed: false },
          anthropic: { id: 'anthropic', name: 'Anthropic', enabled: false, baseUrl: 'https://api.anthropic.com', apiKey: '', isLocal: false },
          'lu-cloud': { id: 'lu-cloud', name: 'LU Cloud', enabled: false, baseUrl: 'https://lu-labs.ai/api/inference/v1', apiKey: '', isLocal: false },
        },
      },
      version: 1,
    }))
  }, PNG)
  await page.goto('/')
  await openNewChat(page)
}

async function send(page: Page, text: string) {
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(text)
  await composer.press('Enter')
}

async function agentReads(page: Page) {
  const toggle = page.getByRole('main').getByRole('button', { name: 'Agent', exact: true })
  await toggle.click()
  await expect(toggle).toHaveAttribute('title', /Agent Mode is on/i)
  await send(page, 'read the image file photo.png and tell me what it shows')
  await page.getByTestId('workspace-ask').getByRole('button', { name: 'Sandbox' }).click()
  await expect(page.getByText('I am through with the picture.')).toBeVisible({ timeout: 30_000 })
}

test('chat: a "vlm" takes the picture, and keeps it for the next question', async ({ page }) => {
  await boot(page, { lmStudioListings: listings('vlm'), attachmentStore: true })
  await page.getByTestId('composer-file-input').setInputFiles(PICTURE)
  await expect(page.getByRole('main').locator('img[src^="data:image"]').first()).toBeVisible()
  await expect(page.getByText(/can't see the picture|cannot see|can't read images/i)).toHaveCount(0)
  await shot(page, 'chat-1-attached')
  await send(page, 'what is this?')
  await expect(page.getByText('A small red dot.').first()).toBeVisible({ timeout: 20_000 })
  await shot(page, 'chat-2-answered')
  await send(page, 'and which color?')
  await expect.poll(async () => (await bodies(page)).filter((b) => b.includes('and which color?')).length, { timeout: 20_000 }).toBeGreaterThan(0)
  const sent = await bodies(page)
  expect(pictures(sent.find((b) => b.includes('what is this?'))!)).toBe(1)
  expect(pictures(sent.find((b) => b.includes('and which color?'))!)).toBe(1)
})

test('agent: image_read hands the picture to a "vlm"', async ({ page }) => {
  await boot(page, { lmStudioListings: listings('vlm'), agentTurns: READ_TURNS })
  await agentReads(page)
  const last = (await bodies(page)).at(-1)!
  expect(pictures(last)).toBe(1)
  expect(last).not.toContain('cannot read pictures')
  await shot(page, 'agent-read')
})

test('agent: a model LM Studio calls a text model is still told so', async ({ page }) => {
  await boot(page, { lmStudioListings: listings('llm'), agentTurns: READ_TURNS })
  await agentReads(page)
  const last = (await bodies(page)).at(-1)!
  expect(pictures(last)).toBe(0)
  expect(last).toContain('cannot read pictures')
})

test('agent: a silent server that refuses the picture does not end the run', async ({ page }) => {
  await boot(page, {
    agentTurns: READ_TURNS,
    chatRefusesPictures: `{"error":{"message":"${MUSE} is not a multimodal model","type":"BadRequestError","code":400}}`,
  })
  await agentReads(page)
  const sent = await bodies(page)
  expect(sent.some((b) => pictures(b) === 1)).toBe(true)
  expect(pictures(sent.at(-1)!)).toBe(0)
  expect(sent.at(-1)).toContain('this model cannot see images')
})

test('code: a silent server that refuses the picture does not end the run', async ({ page }) => {
  await boot(page, { agentTurns: READ_TURNS, chatRefusesPictures: `${MUSE} is not a multimodal model` })
  await page.getByRole('button', { name: 'Code', exact: true }).click()
  await openNewChat(page)
  await send(page, 'read the image file photo.png and tell me what it shows')
  await answerWorkspaceAsk(page)
  await expect(page.getByText('I am through with the picture.')).toBeVisible({ timeout: 30_000 })
  const sent = await bodies(page)
  expect(sent.some((b) => pictures(b) === 1)).toBe(true)
  expect(pictures(sent.at(-1)!)).toBe(0)
  expect(sent.at(-1)).toContain('this model cannot see images')
})
