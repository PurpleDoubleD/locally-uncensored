import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat } from './support/ui'

/**
 * 3.1.8 A/B/C, the pictures for the handover (LU_SHOTS_OUT=<folder>).
 *
 * A: the pill "Only in this folder" / "Whole computer", a click flips it.
 * B: a stopped step with its line and the two buttons, each clicked once with
 *    the repeated step after it, and a closed place without buttons.
 * C: the downgrade hint at the switch (Windows only).
 *
 * The backend is the e2e mock: the switch lives in this file's own state,
 * fs_info answers "escapes the allowed workspace" for a path outside the
 * chat's folders, and the system windows of Rust are not there (a grant is
 * answered yes). The real Rust gates are tested in Rust and on the machines.
 */
const OUT = process.env.LU_SHOTS_OUT ?? ''
const OUTSIDE = '/Users/e2e/Documents/notes.txt'
const STEP = `echo hello > ${OUTSIDE}`

type Backend = { mode: 'off' | 'workspace'; support: string; granted: string[]; asked: string[] }

/** The parts of the backend these pictures need, over the mock. */
function backendInit(init: { mode: 'off' | 'workspace'; support: string }) {
  type Invoke = (cmd: string, args: Record<string, unknown> | undefined) => Promise<unknown>
  type Internals = { invoke: Invoke; __abc?: boolean }
  const w = window as unknown as { __ABC__?: Backend; __TAURI_INTERNALS__?: Internals; __E2E_TOOL_CALLS__?: Array<Record<string, unknown>> }
  const state: Backend = { mode: init.mode, support: init.support, granted: [], asked: [] }
  w.__ABC__ = state
  const status = () => ({ mode: state.mode, blockNetwork: false, support: state.support, note: null })
  const wrap = () => {
    const inner = w.__TAURI_INTERNALS__
    if (!inner || inner.__abc) return
    const base = inner.invoke.bind(inner)
    inner.invoke = (cmd: string, args: Record<string, unknown> | undefined) => {
      state.asked.push(cmd)
      if (cmd === 'agent_sandbox_status') return Promise.resolve(status())
      if (cmd === 'agent_sandbox_set') {
        state.mode = args?.mode === 'off' ? 'off' : 'workspace'
        return Promise.resolve(status())
      }
      // Rust gives a chat the whole computer only while the sandbox is off
      // (commands/filesystem.rs fs_agent_reach).
      if (cmd === 'fs_agent_reach') return Promise.resolve(args?.on === true && state.mode === 'off')
      // B5: what Rust answers for a command Seatbelt really refused (the
      // stderr of the Rust test seatbelt_really_fences_a_command on a Mac).
      if (cmd === 'shell_execute' && String(args?.command ?? '').startsWith('python3 save.py')) {
        ;(w.__E2E_TOOL_CALLS__ ??= []).push({ cmd, command: args?.command })
        return Promise.resolve({
          stdout: '',
          stderr: "PermissionError: [Errno 1] Operation not permitted: '/Users/e2e/Desktop/report.txt'\n[LU sandbox] This command ran in the agent sandbox: it may write only in the agent's folder, and key, token and browser folders are closed. If the sandbox blocked it, the setting is in Settings > Agent > Agent Permissions > Agent works only in its folder (sandbox).",
          exitCode: 1, timedOut: false, sandboxBlocked: true,
        })
      }
      if (cmd === 'agent_folder_offer') return Promise.resolve({ folder: '/Users/e2e/Documents', refused: null })
      if (cmd === 'agent_folder_grant') {
        state.granted.push(String(args?.path))
        return Promise.resolve(String(args?.path))
      }
      if (cmd === 'fs_info') {
        const p = String(args?.path ?? '')
        const inside = p.startsWith('/Users/e2e/agent-workspace') || state.granted.some((g) => p.startsWith(g))
        if (!inside) return Promise.reject(`Path ${p} escapes the allowed workspace`)
        return Promise.resolve({ exists: true, isDir: false, size: 1 })
      }
      return base(cmd, args)
    }
    inner.__abc = true
  }
  wrap()
}

async function boot(page: Page, opts: { mode: 'off' | 'workspace'; support?: string; platform?: 'mac' | 'windows'; turns?: Array<{ text?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }> }> }) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, replyChunkDelayMs: 5,
    platform: opts.platform ?? 'mac',
    agentTurns: opts.turns ?? [{ text: 'ok' }],
  })
  await page.addInitScript(backendInit, { mode: opts.mode, support: opts.support ?? 'seatbelt' })
  await seedOnboardingDone(page)
  await page.addInitScript(() => {
    window.localStorage.setItem('locally-uncensored-permissions', JSON.stringify({
      state: {
        globalPermissions: { filesystem: 'auto', terminal: 'auto', desktop: 'auto', web: 'auto', system: 'auto', image: 'auto', video: 'auto', workflow: 'auto' },
        conversationOverrides: {}, perToolOverrides: {}, modeScope: 'agent',
      },
      version: 2,
    }))
  })
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.goto('/')
}

const pill = (page: Page) => page.getByTestId('agent-reach-pill')

/** The shell commands that really ran (the mock's record of them). */
const shellRan = (page: Page) =>
  page.evaluate(() =>
    ((window as unknown as { __E2E_TOOL_CALLS__?: Array<{ cmd?: string; command?: string }> }).__E2E_TOOL_CALLS__ ?? [])
      .filter((c) => c.cmd === 'shell_execute')
      .map((c) => c.command),
  )

async function agentChat(page: Page, first: string) {
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(first)
  await composer.press('Enter')
  const ask = page.getByTestId('workspace-ask')
  await expect(ask).toBeVisible()
  await ask.getByRole('button', { name: 'Sandbox' }).click()
}

/** David's design rule: the strip above the prompt stays one line, no item alone on a second one. */
async function stripIsOneLine(page: Page) {
  const rows = await page.getByTestId('chat-session-strip').evaluate((strip) => {
    const tops = Array.from(strip.children)
      .map((k) => (k as HTMLElement).getBoundingClientRect())
      .filter((b) => b.width > 0)
      .map((b) => Math.round(b.top + b.height / 2))
    return new Set(tops.map((t) => Math.round(t / 12))).size
  })
  expect(rows).toBe(1)
}

async function shot(page: Page, name: string) {
  if (!OUT) return
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${OUT}/${name}.png` })
}

const blockedTurns = [
  { toolCalls: [{ name: 'shell_execute', args: { command: STEP } }] },
  { text: 'The sandbox stopped that step. I can go on once the folder is allowed.' },
  { toolCalls: [{ name: 'shell_execute', args: { command: STEP } }] },
  { text: 'Done, notes.txt is in your Documents folder.' },
]

test('A: the pill shows the switch and a click flips it', async ({ page }) => {
  await boot(page, { mode: 'workspace' })
  await agentChat(page, 'hello')
  await expect(pill(page)).toHaveText('Only in this folder')
  await shot(page, 'abc-A1-nur-in-diesem-ordner')
  await pill(page).click()
  await expect(pill(page)).toHaveText('Whole computer')
  await stripIsOneLine(page)
  await shot(page, 'abc-A2-nach-klick-ganzer-computer')
  await pill(page).click()
  await expect(pill(page)).toHaveText('Only in this folder')
  await shot(page, 'abc-A3-nach-klick-wieder-ordner')
})

test('B1: a stopped step, "Allow this folder for this chat", the step again', async ({ page }) => {
  await boot(page, { mode: 'workspace', turns: blockedTurns })
  await agentChat(page, 'write hello into my notes')
  const card = page.getByTestId('agent-block')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card.getByTestId('agent-block-allow-folder')).toBeVisible()
  await expect(card.getByTestId('agent-block-whole-computer')).toBeVisible()
  await expect(page.getByText('The sandbox stopped that step.')).toBeVisible({ timeout: 20_000 })
  // The row does not say "Ran" for a step that never ran.
  await expect(page.getByRole('button', { name: /^Stopped: run echo hello/ })).toBeVisible()
  await shot(page, 'abc-B1-karte-mit-beiden-knoepfen')
  await card.getByTestId('agent-block-allow-folder').click()
  await expect(card.getByTestId('agent-block-granted')).toBeVisible()
  await expect(page.getByText('Done, notes.txt is in your Documents folder.')).toBeVisible({ timeout: 20_000 })
  const ran = await shellRan(page)
  expect(ran).toEqual([STEP])
  await expect(page.getByTestId('agent-block')).toHaveCount(1)
  await shot(page, 'abc-B2-ordner-erlaubt-schritt-wiederholt')
})

test('B2: "Work on whole computer", the step again', async ({ page }) => {
  await boot(page, { mode: 'workspace', turns: blockedTurns })
  await agentChat(page, 'write hello into my notes')
  const card = page.getByTestId('agent-block')
  await expect(card.getByTestId('agent-block-whole-computer')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('The sandbox stopped that step.')).toBeVisible({ timeout: 20_000 })
  await card.getByTestId('agent-block-whole-computer').click()
  await expect(card.getByTestId('agent-block-granted')).toBeVisible()
  await expect(pill(page)).toHaveText('Whole computer')
  // On the whole computer the approval mode decides (here Ask): the repeated
  // step outside the folder asks first, as every such step does.
  const approve = page.getByTestId('chat-look-chat').getByRole('button', { name: 'Approve' })
  await expect(approve).toBeVisible({ timeout: 20_000 })
  await shot(page, 'abc-B3a-ganzer-computer-schritt-fragt-nach-freigabe')
  await approve.click()
  await expect(page.getByText('Done, notes.txt is in your Documents folder.')).toBeVisible({ timeout: 20_000 })
  // The repeated step really ran, and its card has no block any more.
  const ran = await shellRan(page)
  expect(ran).toEqual([STEP])
  await expect(page.getByTestId('agent-block')).toHaveCount(1)
  await shot(page, 'abc-B3b-ganzer-computer-schritt-wiederholt')
})

test('B3: a closed place says so, without buttons', async ({ page }) => {
  await boot(page, {
    mode: 'off',
    turns: [
      { toolCalls: [{ name: 'shell_execute', args: { command: 'cat /Users/e2e/.ssh/id_ed25519' } }] },
      { text: 'That file holds a key, I may not read it.' },
    ],
  })
  await agentChat(page, 'show me my ssh key')
  const card = page.getByTestId('agent-block')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card).toHaveAttribute('data-source', 'closed')
  await expect(page.getByText('That file holds a key, I may not read it.')).toBeVisible({ timeout: 20_000 })
  await expect(card.getByRole('button')).toHaveCount(0)
  // The run says it once, on the card: no second line about the same refusal.
  await expect(page.getByText(/Blocked: the model tried/)).toHaveCount(0)
  await stripIsOneLine(page)
  await shot(page, 'abc-B4-geschlossener-ort-ohne-knoepfe')
})

test('B5: the system sandbox refused a write, the card says so with the way on', async ({ page }) => {
  await boot(page, {
    mode: 'workspace',
    turns: [
      { toolCalls: [{ name: 'shell_execute', args: { command: 'python3 save.py' } }] },
      { text: 'The sandbox refused the write to your Desktop.' },
    ],
  })
  await agentChat(page, 'run save.py')
  const card = page.getByTestId('agent-block')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card).toHaveAttribute('data-source', 'os')
  await expect(card.getByTestId('agent-block-whole-computer')).toBeVisible()
  await expect(page.getByText('The sandbox refused the write to your Desktop.')).toBeVisible({ timeout: 20_000 })
  await shot(page, 'abc-B5-systemsandbox-blockt-schreiben')
})

test('C: Windows names the downgrade at the switch', async ({ page }) => {
  await boot(page, { mode: 'workspace', support: 'windows', platform: 'windows' })
  await page.getByRole('banner').getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  const row = page.getByText('Agent works only in its folder (sandbox)', { exact: true })
  if (!(await row.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Agent Permissions', exact: true }).click()
  }
  await row.scrollIntoViewIfNeeded()
  const hint = page.getByText(/After a crash or a power cut they stay sealed/)
  await expect(hint).toBeVisible()
  await hint.scrollIntoViewIfNeeded()
  // Beta behind the label, on Windows only (lib/beta.ts).
  await expect(page.locator('[data-beta="windows-sandbox"]')).toHaveText('Beta')
  await shot(page, 'abc-C-downgrade-hinweis-windows')
})

test('C2: no Beta at the switch on macOS', async ({ page }) => {
  await boot(page, { mode: 'workspace', support: 'seatbelt', platform: 'mac' })
  await page.getByRole('banner').getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  const row = page.getByText('Agent works only in its folder (sandbox)', { exact: true })
  if (!(await row.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Agent Permissions', exact: true }).click()
  }
  await expect(row).toBeVisible()
  await expect(page.locator('[data-beta="windows-sandbox"]')).toHaveCount(0)
})
