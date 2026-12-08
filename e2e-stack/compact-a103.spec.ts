import { test, expect, type Page, type Request } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tauriMockInit, DEFAULT_MODEL_NAME, DEFAULT_ASSISTANT_REPLY } from '../e2e/support/tauri-mock'
import { seedOnboardingDone, cloudSwitch } from '../e2e/support/cloud-mock'
import { openNewChat } from '../e2e/support/ui'

/**
 * A103: the auto-compaction in a long Agent run on LU Cloud, the desktop UI
 * against the local web stack with a REAL upstream behind its chat proxy.
 *
 * The run reads a large folder file by file until the payload passes the
 * threshold of the default send window (32K), so the run summarises its
 * older steps, and goes on. A second message then starts a new turn, whose
 * check at the start keeps a compaction in the conversation. Every summary
 * request and its answer are written to LU_A103_PROOF: tokens, characters,
 * finish reason, reasoning.
 *
 * Needs a stack whose chat proxy reaches a real upstream; with the stand-in
 * the model is a local one and proves nothing about A103.
 *
 * LU_A103_FILES and LU_A103_THRESHOLD keep a run short: fewer files and a
 * low threshold bring the compactions early.
 *
 * Run: LU_A103_MODEL='GLM 5\.3$' LU_A103_PROOF=<dir> \
 *      node scripts/create-chat-stack-probe.mjs <web repo> e2e-stack/compact-a103.spec.ts
 */
const CLOUD = process.env.LU_STACK_CLOUD ?? ''
const PROOF = process.env.LU_A103_PROOF ?? ''
const MODEL = new RegExp(process.env.LU_A103_MODEL ?? '^GLM 5\\.3$')
const LABEL = process.env.LU_A103_LABEL ?? 'run'
const FILES = Number(process.env.LU_A103_FILES ?? 36)
/** A fixed compaction threshold (0.3 to 0.95), so a short run compacts early. Unset: the app's own. */
const THRESHOLD = process.env.LU_A103_THRESHOLD ? Number(process.env.LU_A103_THRESHOLD) : undefined
test.use({ actionTimeout: 60_000 })

type Account = { email: string; password: string }
const ACCOUNT = JSON.parse(process.env.LU_STACK_RELEASED ?? '{}') as Account

/** A large folder: modules of about 6,000 characters, each with one value that matters. */
function folder(): Record<string, string> {
  const files: Record<string, string> = {}
  for (let i = 0; i < FILES; i++) {
    const body = Array.from({ length: 70 }, (_, k) =>
      `export function step${i}_${k}(rows: Row[]): Row[] { return rows.filter((r) => r.weight > ${k}).map((r) => ({ ...r, tag: 'm${i}' })) }`,
    ).join('\n')
    files[`src/mod${i}.ts`] = `// module ${i}\nexport const LIMIT = ${1000 + i * 37}\n${body}\n`
  }
  files['src/extra.ts'] = '// extra\nexport const LIMIT = 4242\n'
  return files
}

interface Call { kind: 'first' | 'merge'; model: string; maxTokens: number | null; effort: string | null; promptChars: number; status?: number; finish?: string | null; contentChars?: number; reasoningChars?: number; usage?: unknown }

function isSummary(body: string): 'first' | 'merge' | null {
  if (body.includes('Below is the record of an earlier part of a conversation')) return 'merge'
  if (body.includes('Below is part of a conversation that is about to be removed')) return 'first'
  return null
}

/** Reads an SSE body of the proxy: content, reasoning, finish, usage. */
function readSse(text: string): Pick<Call, 'finish' | 'contentChars' | 'reasoningChars' | 'usage'> {
  let content = 0
  let reasoning = 0
  let finish: string | null = null
  let usage: unknown
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
    try {
      const j = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string }; finish_reason?: string | null }>; usage?: unknown }
      const c = j.choices?.[0]
      content += c?.delta?.content?.length ?? 0
      reasoning += (c?.delta?.reasoning_content ?? c?.delta?.reasoning ?? '').length
      if (c?.finish_reason) finish = c.finish_reason
      if (j.usage) usage = j.usage
    } catch { /* not a JSON line */ }
  }
  return { finish, contentChars: content, reasoningChars: reasoning, usage }
}

const stored = (page: Page) => page.evaluate(async () => {
  const raw: string | null = await new Promise((res) => {
    const req = indexedDB.open('locally-uncensored-store', 1)
    req.onsuccess = () => {
      const r = req.result.transaction('kv', 'readonly').objectStore('kv').get('chat-conversations')
      r.onsuccess = () => res(typeof r.result === 'string' ? r.result : null)
      r.onerror = () => res(null)
    }
    req.onerror = () => res(null)
  })
  return (raw ? JSON.parse(raw).state.conversations : []) as Array<{ id: string; compactions?: Array<{ summary: string; trigger: string; replaced: number; tokensBefore: number; tokensAfter: number }>; messages: Array<{ role: string; content: string; id: string }> }>
})

async function ask(page: Page, text: string) {
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 60_000 })
  await composer.fill(text)
  await page.waitForTimeout(500)
  await composer.press('Enter')
}

/** Waits until the run has ended: the Send button is back. */
async function runEnds(page: Page, minutes: number) {
  await page.waitForTimeout(5_000)
  const send = page.getByRole('button', { name: 'Send message' })
  const until = Date.now() + minutes * 60_000
  let n = 0
  // A model that wants a shell command first is told no: the audit needs
  // file_read only, and the run goes on after the refusal.
  const reject = page.getByRole('button', { name: 'Reject', exact: true }).first()
  while (Date.now() < until) {
    if (await send.isVisible().catch(() => false)) return
    if (await reject.isVisible().catch(() => false)) await reject.click().catch(() => {})
    if (PROOF && n % 6 === 0) await page.screenshot({ path: join(PROOF, `${LABEL}-watch-${String(n).padStart(3, '0')}.png`) }).catch(() => {})
    n++
    await page.waitForTimeout(10_000)
  }
  throw new Error(`the run did not end within ${minutes} minutes`)
}

test(`A103: a long Agent run on LU Cloud compacts and goes on (${LABEL})`, async ({ page }) => {
  test.setTimeout(75 * 60_000)
  const calls: Call[] = []
  const pending = new Map<Request, Call>()
  page.on('request', (req) => {
    if (req.method() !== 'POST' || !req.url().startsWith(`${CLOUD}/api/inference/v1/chat/completions`)) return
    const body = req.postData() ?? ''
    const kind = isSummary(body)
    if (!kind) return
    const j = JSON.parse(body) as { model?: string; max_tokens?: number; reasoning_effort?: string; messages?: Array<{ content?: string }> }
    const call: Call = { kind, model: String(j.model), maxTokens: j.max_tokens ?? null, effort: j.reasoning_effort ?? null, promptChars: String(j.messages?.[0]?.content ?? '').length }
    calls.push(call)
    pending.set(req, call)
  })
  page.on('response', async (res) => {
    const call = pending.get(res.request())
    if (!call) return
    call.status = res.status()
    Object.assign(call, readSse(await res.text().catch(() => '')))
  })

  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, files: folder() })
  await seedOnboardingDone(page)
  if (THRESHOLD !== undefined) {
    await page.addInitScript((t: number) => {
      const raw = window.localStorage.getItem('chat-settings')
      const env = raw ? JSON.parse(raw) : { state: { settings: {} }, version: 10 }
      env.state.settings = { ...env.state.settings, autoCompactThreshold: t }
      window.localStorage.setItem('chat-settings', JSON.stringify(env))
    }, THRESHOLD)
  }
  await page.goto('/')
  await cloudSwitch(page).click()
  await page.getByRole('button', { name: /Already (subscribed|bought)\? Sign in/i }).click()
  await page.getByPlaceholder('Email').fill(ACCOUNT.email)
  await page.getByPlaceholder('Password').fill(ACCOUNT.password)
  await page.getByRole('button', { name: /^Sign in$/i }).click()
  await expect(cloudSwitch(page)).toBeChecked({ timeout: 30_000 })

  await page.getByRole('button', { name: 'Select chat model', exact: true }).click()
  await page.getByRole('button', { name: MODEL }).first().click()
  await openNewChat(page)
  const toggle = page.getByRole('main').getByRole('button', { name: 'Agent', exact: true })
  await expect(toggle).toBeVisible({ timeout: 45_000 })
  await toggle.click()
  const fresh = page.getByRole('button', { name: 'New Agent Chat' })
  if (await fresh.isVisible({ timeout: 3_000 }).catch(() => false)) await fresh.click()
  const sandbox = page.getByRole('button', { name: /^Sandbox/ })
  if (await sandbox.isVisible({ timeout: 5_000 }).catch(() => false)) await sandbox.click()

  const list = Array.from({ length: FILES }, (_, i) => `src/mod${i}.ts`).join(', ')
  await ask(page, `Audit this project folder. Read every one of these files with file_read, one file per step, in this order (they exist; do not list the folder, call file_read on each path directly): ${list}. After each file say in one short line what its LIMIT is. Do not skip a file and do not stop before the last one. At the end give the sum of all LIMIT values.`)
  // The agent asks where to work before its first step.
  const where = page.getByRole('main').getByRole('button', { name: /^Sandbox$/ }).last()
  if (await where.isVisible({ timeout: 30_000 }).catch(() => false)) await where.click()
  await runEnds(page, 45)
  if (PROOF) { mkdirSync(PROOF, { recursive: true }); await page.screenshot({ path: join(PROOF, `${LABEL}-1-lauf.png`), fullPage: false }) }

  await ask(page, 'Now read src/extra.ts. Then tell me its LIMIT, and the LIMIT of src/mod2.ts as you recorded it earlier.')
  await runEnds(page, 15)
  if (PROOF) await page.screenshot({ path: join(PROOF, `${LABEL}-2-weiter.png`), fullPage: false })

  await page.waitForTimeout(3_000)
  const convs = await stored(page)
  const conv = convs.find((c) => c.messages.some((m) => m.content.includes('Audit this project folder')))
  const answers = (conv?.messages ?? []).filter((m) => m.role === 'assistant').map((m) => m.content)
  const proof = {
    label: LABEL,
    model: String(MODEL),
    files: FILES,
    calls,
    stored: (conv?.compactions ?? []).map((r) => ({ trigger: r.trigger, replaced: r.replaced, tokensBefore: r.tokensBefore, tokensAfter: r.tokensAfter, chars: r.summary.length })),
    lastAnswer: answers.at(-1)?.slice(0, 600) ?? '',
    runNotices: (conv?.messages ?? []).filter((m) => m.id.startsWith('autocompact-')).map((m) => m.content.slice(0, 200)),
  }
  if (PROOF) writeFileSync(join(PROOF, `${LABEL}.json`), JSON.stringify(proof, null, 2))
  console.log(JSON.stringify(proof, null, 2))
  expect(calls.length).toBeGreaterThan(0)
})
