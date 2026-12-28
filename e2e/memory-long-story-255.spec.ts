import { expect, test, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat, appModules, type AppWindow } from './support/ui'

/**
 * GH #255 in the real interface, measured at the request the model receives.
 *
 * 1. A memory of more than 500 characters goes whole.
 * 2. The brain icon shows the block of the last request, character for character.
 * 3. Auto-extract answers UPDATE for a memory the user wrote, and for one the
 *    user rewrote by hand: both keep the user's text.
 *
 * Run: npx playwright test e2e/memory-long-story-255.spec.ts --project=chromium
 */
const DAY = '2024年11月21日 木曜日。' + '朝は雨で、二人は駅前の喫茶店で待ち合わせた。'.repeat(52) + '夜、ミナは赤い傘を公園のベンチに忘れた。'
const MERGED = 'Mina and Yuu met at a cafe.'
const REPLY = 'Mina left her red umbrella on the bench in the park. ' + 'It rained all morning and the two of them met at the cafe by the station. '.repeat(3)
const BRAIN = 'Memory: view, add or delete the context injected into prompts'

/** Answers for the two silent memory calls and vectors that land in the merge band. */
function memoryModel(merged: string) {
  const bridge = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>, o?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__
  const original = bridge.invoke.bind(bridge)
  const calls: string[] = []
  Reflect.set(window, '__MEMORY_CALLS__', calls)
  bridge.invoke = (cmd, args, o) => {
    const body = String(args?.body ?? '')
    const url = String(args?.url ?? '')
    if (url.includes('embed')) {
      const input = (JSON.parse(body || '{}') as { input?: string | string[] }).input ?? []
      const vectors = (Array.isArray(input) ? input : [input]).map((t) => (t.includes('EXTRACTED') ? [0.8, 0.6] : [1, 0]))
      return Promise.resolve(JSON.stringify({ embeddings: vectors, data: vectors.map((embedding, index) => ({ index, embedding })) }))
    }
    let say = ''
    if (body.includes('memory reconciliation system')) {
      calls.push('resolve')
      const id = /- id: (\S+?)\\n/.exec(body)?.[1]
      say = JSON.stringify({ action: 'UPDATE', targetId: id, mergedContent: merged })
    } else if (body.includes('shouldSave')) {
      calls.push('extract')
      say = JSON.stringify({ shouldSave: true, memories: [{ type: 'user', title: 'EXTRACTED Nov 21', description: '', content: 'Mina met Yuu at a cafe.', tags: [] }] })
    }
    if (!say) return original(cmd, args, o)
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: say }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
    const bytes = Array.from(new TextEncoder().encode(sse))
    const channel = args?.onChunk as { onmessage?: (b: number[]) => void } | undefined
    if (!channel) return Promise.resolve(bytes)
    setTimeout(() => { channel.onmessage?.(bytes); channel.onmessage?.([]) }, 0)
    return Promise.resolve(null)
  }
}

async function start(page: Page): Promise<void> {
  await page.route('**/*', (route) => (['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort()))
  await page.addInitScript(tauriMockInit, { assistantReply: REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'mac' as const })
  await page.addInitScript(memoryModel, MERGED)
  await seedOnboardingDone(page)
  await page.goto('/')
  await openNewChat(page)
}

async function addByHand(page: Page, title: string, text: string): Promise<void> {
  await page.getByTitle(BRAIN).click()
  await page.getByTitle('Add a memory').click()
  await page.getByPlaceholder('Title (optional)').fill(title)
  await page.getByPlaceholder(/What should the model always remember/).fill(text)
  await page.getByRole('button', { name: 'Save memory' }).click()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
}

async function ask(page: Page, text: string, nth: number): Promise<void> {
  await page.locator('textarea').first().fill(text)
  await page.getByRole('button', { name: /Send message/i }).click()
  await expect(page.getByRole('main').getByText(/Mina left her red umbrella/)).toHaveCount(nth, { timeout: 20_000 })
  await expect(page.getByRole('button', { name: /Send message/i })).toBeVisible()
}

/** The brain icon, open and faded in. */
async function openBrain(page: Page): Promise<void> {
  await page.getByTitle(BRAIN).click()
  await expect.poll(() => page.locator('.lu-dialog').last().evaluate((el) => getComputedStyle(el.parentElement!).opacity)).toBe('1')
}

/** The memory block of the request that carried this question. */
async function sentBlock(page: Page, question: string): Promise<string> {
  const bodies = await page.evaluate(() => (Reflect.get(window, '__E2E_CHAT_BODIES__') as string[] | undefined) ?? [])
  const body = bodies.find((b) => b.includes(question))
  expect(body, 'the request reached the model').toBeDefined()
  const text = (JSON.parse(body!) as { messages: Array<{ content: unknown }> }).messages.map((m) => String(m.content)).join('\n')
  return /<remembered_context>[\s\S]*?<\/remembered_context>/.exec(text)?.[0] ?? ''
}

test('a long memory reaches the model whole and the brain icon shows exactly that block', async ({ page }, info) => {
  await start(page)
  await addByHand(page, '2024年11月21日', DAY)
  await addByHand(page, 'Tea', 'Mara likes green tea.')
  const question = '11月21日に傘はどうなった？'
  await ask(page, question, 1)
  const sent = await sentBlock(page, question)
  await openBrain(page)
  const shown = page.locator('.lu-dialog pre').last()
  await expect(shown).toBeVisible()
  await shown.evaluate((el) => { el.scrollTop = el.scrollHeight })
  await page.screenshot({ path: info.outputPath('brain-icon.png') })
  console.log(`[255] memory ${[...DAY].length} characters, block sent ${sent.length}, block shown ${(await shown.textContent())?.length}`)
  console.log(`[255] ${(await page.locator('.lu-dialog').last().innerText()).match(/.*sent, .*tokens/)?.[0] ?? 'no summary in this version'}`)
  expect.soft(sent, 'whole, with the fact at its end').toContain(DAY)
  expect.soft(await shown.textContent(), 'shown is what was sent').toBe(sent)
})

test('the brain icon shows the memories of the project and the question, not the newest ones', async ({ page }, info) => {
  await start(page)
  await appModules(page, ['/src/stores/memoryStore.ts', '/src/stores/chatStore.ts'])
  await page.evaluate((day) => {
    const { useMemoryStore } = (window as unknown as AppWindow).__APP__['/src/stores/memoryStore.ts'] as typeof import('../src/stores/memoryStore')
    const { useChatStore } = (window as unknown as AppWindow).__APP__['/src/stores/chatStore.ts'] as typeof import('../src/stores/chatStore')
    const add = (title: string, content: string, scope?: string) => useMemoryStore.getState().addMemory({ type: 'user', title, description: '', content, tags: [], source: 'manual', scope })
    add('Umbrella day', day, 'story')
    add('Tea', 'Mara likes green tea.')
    add('Bakery', 'The bakery opens at six.')
    useChatStore.getState().setConversationMemoryScope(useChatStore.getState().activeConversationId!, 'story')
  }, DAY)
  const question = 'What about the umbrella?'
  await ask(page, question, 1)
  const sent = await sentBlock(page, question)
  await openBrain(page)
  const shown = page.locator('.lu-dialog pre').last()
  await expect(shown).toBeVisible()
  await page.screenshot({ path: info.outputPath('brain-icon-project.png') })
  const text = (await shown.textContent()) ?? ''
  // A small window has a small token budget. What it cuts is marked in the text and named above it.
  const names = (block: string) => ['Umbrella day', 'Tea', 'Bakery'].filter((t) => block.includes(`- ${t}:`)).join(', ')
  console.log(`[255] project chat, sent: ${names(sent)}; shown: ${names(text)}`)
  expect(sent).toContain('- Umbrella day:')
  expect(text).toBe(sent)
})

for (const own of ['written', 'rewritten'] as const) {
  test(`Auto-extract keeps a memory the user has ${own} by hand`, async ({ page }, info) => {
    await start(page)
    if (own === 'written') await addByHand(page, 'Story day', DAY)
    else {
      await appModules(page, ['/src/stores/memoryStore.ts'])
      await page.evaluate(() => {
        const { useMemoryStore } = (window as unknown as AppWindow).__APP__['/src/stores/memoryStore.ts'] as typeof import('../src/stores/memoryStore')
        useMemoryStore.getState().addMemory({ type: 'user', title: 'Story day', description: '', content: 'Mina was at a cafe.', tags: [], source: 'conv-0', sourceKind: 'chat' }, { auto: true })
      })
      await page.getByTitle(BRAIN).click()
      await page.getByLabel('Edit Story day').click()
      await page.getByRole('textbox', { name: 'Memory', exact: true }).fill(DAY)
      await page.getByTestId('memory-save').click()
      await page.getByRole('button', { name: 'Close', exact: true }).click()
    }
    for (let i = 1; i <= 3; i++) await ask(page, `What happened on that day, part ${i}?`, i)
    // The model was really asked to merge, and answered UPDATE.
    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__MEMORY_CALLS__') as string[]), { timeout: 20_000 }).toContain('resolve')
    await page.waitForTimeout(500)
    await appModules(page, ['/src/stores/memoryStore.ts'])
    const texts = await page.evaluate(() => {
      const { useMemoryStore } = (window as unknown as AppWindow).__APP__['/src/stores/memoryStore.ts'] as typeof import('../src/stores/memoryStore')
      return useMemoryStore.getState().entries.filter((e) => !e.stale).map((e) => e.content)
    })
    await openBrain(page)
    await page.getByText('Story day', { exact: true }).first().click()
    await page.screenshot({ path: info.outputPath(`after-extract-${own}.png`) })
    console.log(`[255] ${own}: stored after UPDATE: ${texts.map((t) => `${[...t].length} characters "${t.slice(0, 40)}"`).join(' | ')}`)
    expect(texts).toEqual([DAY])
  })
}
