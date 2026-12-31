import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, DEFAULT_ASSISTANT_REPLY } from './support/tauri-mock'
import { seedOnboardingDone, routeCloud, signInViaGate, cloudSwitch } from './support/cloud-mock'
import { answerWorkspaceAsk, expectWorkspaceAsk } from './support/ui'

/**
 * Discord, 30.12.2026: a customer on LU Cloud could not send anything in the
 * Code tab, "everything is blocked", with an open plan on screen, also after a
 * new installation.
 *
 * LU Cloud is a stand-in here, no account and no credits. A model step answers,
 * hangs, or is refused, as `plan` says. The one rule every test checks: a
 * message a person sent reaches the model, stands in the transcript, waits
 * visibly, or is still in the field. It never just goes.
 */
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type' }
type Step = 'answer' | 'plan' | 'hang' | 401 | 402
type Cloud = { bodies: string[]; next: Step[]; then: Step }

async function boot(page: Page): Promise<Cloud> {
  const cloud: Cloud = { bodies: [], next: [], then: 'answer' }
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, files: {} })
  await seedOnboardingDone(page)
  await page.addInitScript(() => {
    const w = window as unknown as { __HOLD__: Record<string, 'hang' | 'fail'>; __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> } }
    w.__HOLD__ = JSON.parse(sessionStorage.getItem('hold') ?? '{}')
    const invoke = w.__TAURI_INTERNALS__.invoke
    w.__TAURI_INTERNALS__.invoke = (c, a) => {
      const how = w.__HOLD__[c]
      if (how === 'hang') return new Promise(() => {})
      if (how === 'fail') return Promise.reject(new Error(`${c} failed`))
      // The keychain outlives a restart, the stand-in's does not.
      const { account: key, value } = (a ?? {}) as { account?: string; value?: string }
      if (c === 'secret_set') sessionStorage.setItem(`secret:${key}`, String(value))
      if (c === 'secret_delete') sessionStorage.removeItem(`secret:${key}`)
      if (c === 'secret_get') return Promise.resolve(sessionStorage.getItem(`secret:${key}`))
      return invoke(c, a)
    }
  })
  // A restart keeps what is on disk. The seed above would set the app back.
  await page.addInitScript(() => {
    const kept = sessionStorage.getItem('disk')
    if (kept) { localStorage.clear(); for (const [k, v] of Object.entries(JSON.parse(kept) as Record<string, string>)) localStorage.setItem(k, v) }
  })
  await routeCloud(page, { license: 'active', access: true, mediaLive: true, paidPlan: true })
  await page.route('**/api/inference/v1/models', (route) => route.fulfill({
    status: 200, headers: cors, contentType: 'application/json',
    body: JSON.stringify({ object: 'list', data: [{ id: 'moonshotai/Kimi-K2.6', name: 'Kimi K2.6', context_length: 262144, supports_tools: true, think: 'never' }] }),
  }))
  await page.route('**/api/inference/v1/chat/completions', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    cloud.bodies.push(route.request().postData() ?? '')
    const step = cloud.next.shift() ?? cloud.then
    if (step === 'hang') return
    if (typeof step === 'number') {
      const error = step === 401 ? { message: 'Session expired', code: 'unauthorized' } : { message: 'Out of credits', code: 'credits_exhausted' }
      return route.fulfill({ status: step, headers: cors, contentType: 'application/json', body: JSON.stringify({ error }) })
    }
    const delta = step === 'plan'
      ? { tool_calls: [{ index: 0, id: `c${cloud.bodies.length}`, type: 'function', function: { name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: 'Read the code', status: 'completed' }, { content: 'Write the tests', status: 'in_progress' }] }) } }] }
      : { content: `ANSWER ${cloud.bodies.length}` }
    const sse = [
      { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: step === 'plan' ? 'tool_calls' : 'stop' }] },
    ].map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
    return route.fulfill({ status: 200, headers: cors, contentType: 'text/event-stream', body: sse }).catch(() => {})
  })
  await page.goto('/')
  await signInViaGate(page)
  await expect(cloudSwitch(page)).toBeChecked()
  await page.getByRole('button', { name: /New Chat/i }).first().click()
  await page.getByRole('button', { name: 'Select chat model', exact: true }).click()
  await page.getByRole('button', { name: /Kimi K2\.6/ }).first().click()
  await page.keyboard.press('Escape')
  return cloud
}

async function newChat(page: Page) {
  await expect(async () => {
    await page.getByRole('button', { name: /New Chat/i }).first().click()
    await expect(field(page)).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}
async function openCode(page: Page) {
  await page.getByRole('button', { name: 'Code', exact: true }).click()
  await newChat(page)
}
async function restart(page: Page) {
  await page.evaluate(() => sessionStorage.setItem('disk', JSON.stringify({ ...localStorage })))
  await page.reload()
  await expect(page.getByRole('button', { name: 'Code', exact: true })).toBeVisible({ timeout: 20_000 })
}
const field = (page: Page) => page.locator('textarea').first()
async function send(page: Page, text: string) {
  await expect(field(page)).toBeEnabled({ timeout: 20_000 })
  await field(page).fill(text)
  await field(page).press('Enter')
}
const hold = (page: Page, what: Record<string, 'hang' | 'fail'>) =>
  page.evaluate((h) => { (window as unknown as { __HOLD__: unknown }).__HOLD__ = h; sessionStorage.setItem('hold', JSON.stringify(h)) }, what)
const got = (cloud: Cloud, text: string) => () => cloud.bodies.some((b) => b.includes(text))
/** In the transcript, in the waiting line, or still in the field. */
async function still(page: Page, text: string) {
  return (await field(page).inputValue()).includes(text) || (await page.getByText(text, { exact: false }).count()) > 0
}

test('a Code run that hangs with an open plan does not hold the other Code chats', async ({ page }) => {
  const cloud = await boot(page)
  await openCode(page)
  cloud.next = ['plan', 'hang']
  await send(page, 'FIRST build it')
  await expect.poll(() => cloud.bodies.length, { timeout: 20_000 }).toBe(2)
  await newChat(page)
  await send(page, 'SECOND in a new chat')
  await expect.poll(got(cloud, 'SECOND in a new chat'), { timeout: 8_000 }).toBe(true)
})

test('a Code run that hangs does not hold an older Code chat the user goes back to', async ({ page }) => {
  const cloud = await boot(page)
  await openCode(page)
  await send(page, 'OLDER chat')
  await expect(page.getByText('ANSWER 1')).toBeVisible({ timeout: 20_000 })
  await newChat(page)
  cloud.then = 'hang'
  await send(page, 'HANGING chat')
  await expect.poll(got(cloud, 'HANGING chat'), { timeout: 20_000 }).toBe(true)
  cloud.then = 'answer'
  const open = page.getByRole('button', { name: 'Expand sidebar' })
  if (await open.isVisible()) await open.click()
  await page.getByRole('complementary').getByText(/OLDER chat/).first().click()
  await expect(page.getByText('ANSWER 1')).toBeVisible()
  await send(page, 'BACK in the older one')
  await expect.poll(got(cloud, 'BACK in the older one'), { timeout: 8_000 }).toBe(true)
})

test('after a restart in the middle of a hanging run, the same chat and a new one both send', async ({ page }) => {
  const cloud = await boot(page)
  await openCode(page)
  cloud.next = ['plan', 'hang']
  await send(page, 'FIRST build it')
  await expect.poll(() => cloud.bodies.length, { timeout: 20_000 }).toBe(2)
  await page.waitForTimeout(1500)
  await restart(page)
  await expect(cloudSwitch(page), 'the stand-in lost the cloud').toBeChecked()
  await page.getByRole('button', { name: 'Code', exact: true }).click()
  await page.getByText('FIRST build it').first().click().catch(() => {})
  await send(page, 'SECOND same chat')
  await expect.poll(got(cloud, 'SECOND same chat'), { timeout: 10_000 }).toBe(true)
  await newChat(page)
  await send(page, 'THIRD new chat')
  await expect.poll(got(cloud, 'THIRD new chat'), { timeout: 10_000 }).toBe(true)
})

for (const command of ['list_agent_workspaces', 'fs_agent_reach']) {
  test(`Code: ${command} never answers, the next message is not lost and Stop frees the chat`, async ({ page }) => {
    const cloud = await boot(page)
    await openCode(page)
    await hold(page, { [command]: 'hang' })
    await send(page, 'FIRST build it')
    await page.waitForTimeout(1500)
    expect(await still(page, 'FIRST build it'), 'the first message is not on screen').toBe(true)
    await send(page, 'SECOND after it hung')
    await page.waitForTimeout(500)
    expect(await still(page, 'SECOND after it hung') || got(cloud, 'SECOND after it hung')(), 'the message is gone').toBe(true)
    // Stop lets the waiting message go next, so the step answers again by then.
    await hold(page, {})
    await page.getByRole('button', { name: /^Stop/ }).first().click({ timeout: 5_000 })
    await send(page, 'THIRD after Stop')
    await expect.poll(got(cloud, 'THIRD after Stop'), { timeout: 10_000 }).toBe(true)
  })
}

test('Code: a folder listing that never answers does not hold the run', async ({ page }) => {
  const cloud = await boot(page)
  await openCode(page)
  await hold(page, { list_agent_workspaces: 'hang' })
  await send(page, 'FIRST build it')
  await expect.poll(got(cloud, 'FIRST build it'), { timeout: 15_000 }).toBe(true)
})

for (const command of ['fs_agent_reach', 'bundled_embed_status']) {
  test(`Agent: ${command} never answers, Stop frees it and a new chat answers`, async ({ page }) => {
    test.setTimeout(90_000)
    const cloud = await boot(page)
    const agentChat = async () => {
      await newChat(page)
      const toggle = page.getByRole('main').getByRole('button', { name: 'Agent', exact: true })
      if (!/is on/i.test((await toggle.getAttribute('title')) ?? '')) await toggle.click()
      expectWorkspaceAsk(page)
    }
    await agentChat()
    await hold(page, { [command]: 'hang' })
    await send(page, 'FIRST look around')
    await answerWorkspaceAsk(page)
    await page.waitForTimeout(1500)
    expect(await still(page, 'FIRST look around'), 'the message is not on screen').toBe(true)
    await page.getByRole('button', { name: /^Stop/ }).first().click({ timeout: 5_000 })
    await hold(page, {})
    await agentChat()
    await send(page, 'SECOND in a new chat')
    await answerWorkspaceAsk(page)
    await expect.poll(got(cloud, 'SECOND in a new chat'), { timeout: 30_000 }).toBe(true)
  })
}

test('Code: an ended cloud sign-in is said in words, with a way to sign in, and the next message goes out', async ({ page }) => {
  const cloud = await boot(page)
  await openCode(page)
  cloud.then = 401
  await send(page, 'FIRST build it')
  await expect(page.getByText('Your LU Cloud sign-in has ended.').first()).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/HTTP 401/)).toHaveCount(0)
  await expect(page.getByTestId('run-error-actions').getByRole('button', { name: 'Sign in' })).toBeVisible()
  cloud.then = 'answer'
  await send(page, 'SECOND after it')
  await expect.poll(got(cloud, 'SECOND after it'), { timeout: 10_000 }).toBe(true)
  await expect(page.getByText(/^ANSWER/).first()).toBeVisible()
})

test('Code: empty credits are said, and the next message goes out', async ({ page }) => {
  const cloud = await boot(page)
  await openCode(page)
  cloud.next = [402]
  await send(page, 'FIRST build it')
  await expect(page.getByText(/You.re out of credits/).first()).toBeVisible({ timeout: 20_000 })
  await page.keyboard.press('Escape')
  await send(page, 'SECOND after it')
  await expect.poll(got(cloud, 'SECOND after it'), { timeout: 10_000 }).toBe(true)
})
