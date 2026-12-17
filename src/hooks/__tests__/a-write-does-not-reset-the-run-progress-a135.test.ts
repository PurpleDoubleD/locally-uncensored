/**
 * @vitest-environment jsdom
 *
 * A135 (GitHub #314, PR #362 by mr-codastic): the agent stops in the middle of
 * a project without a word. Qwen 3.6 35B A3B, Agent with sandbox, "build a
 * simple, colorful html tetris game". Asked why, the model said it wrote
 * "STAGE 1 CONTINUED: CSS styling" and never called file_write.
 *
 * 3.1.7 added a push for such a round (lib/unfinished-announcement.ts), and a
 * push for a round that only thought (G17). Both read "has a call run since"
 * from `executedCallKeys.size`. That set is the repeat guard, and it is
 * emptied after every writing call (the epoch reset, audit B1). So after
 * file_write the run looked as if nothing had ever run:
 *   - write, announce, write, announce: the second announcement got no push
 *     (0 calls "since" the first push) and ended the run, the task half done;
 *   - write, a round that only thinks: G17 saw no work done and ended the run.
 * With Think off, the thought was also thrown away before G17 read it, so a
 * local reasoner that thinks anyway ended the run on its first silent round.
 *
 * Driven through the real `useAgentChat().sendAgentMessage` with a played
 * model. Only the network is replaced.
 *
 * Run: npx vitest run src/hooks/__tests__/a-write-does-not-reset-the-run-progress-a135.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('../../api/cloud/supabase', () => ({ getAccessToken: async () => 'session-token-abc' }))
vi.mock('../../api/rag', () => ({
  retrieveContext: async () => ({ context: { chunks: [], query: '', documentIds: [] }, scoredChunks: [] }),
  generateEmbeddings: async () => [[0.1, 0.2]],
}))
vi.mock('../../lib/ttsBridge', () => ({ autoSpeak: () => {} }))
vi.mock('../../api/vram-handoff', () => ({ requestGenerationCancel: () => {} }))
vi.mock('../useMemory', () => ({
  useMemory: () => ({ extractAndSave: async () => {} }),
  extractMemoriesFromPair: async () => {},
}))

import { useAgentChat } from '../useAgentChat'
import { useChatStore } from '../../stores/chatStore'
import { useModelStore } from '../../stores/modelStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useProviderStore } from '../../stores/providerStore'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useAgentLoopStore } from '../../stores/agentLoopStore'
import { useGenerationStore } from '../../stores/generationStore'
import { useTodoStore } from '../../stores/todoStore'
import { useToolAuditStore } from '../../stores/toolAuditStore'
import { usePermissionStore } from '../../stores/permissionStore'
import { DEFAULT_SETTINGS } from '../../lib/constants'
import { __resetRunStopsForTests } from '../../lib/run-stop'
import { _resetCreditLedger } from '../../lib/agent-core/credit-ledger'
import { ANNOUNCEMENT_CONTINUE_STEER } from '../../lib/unfinished-announcement'
import { REASONING_CONTINUE_STEER } from '../../lib/reasoning-round'
import { toolRegistry, registerBuiltinTools } from '../../api/mcp'

const MODEL = 'lu-cloud::direct/deepseek-v4.1-flash'
const ORDER = 'Build a simple, colorful html tetris game'

let bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
let script: Array<(i: number) => Response> = []

const sse = (chunks: unknown[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
const text = (t: string) => () => sse([
  { choices: [{ delta: { role: 'assistant', content: t } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }] },
])
/** A round that only thinks: reasoning on its own channel, no words, no call. */
const thinkOnly = (t: string) => () => sse([
  { choices: [{ delta: { role: 'assistant', reasoning_content: t } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }] },
])
const write = (path: string) => (i: number) => sse([
  { choices: [{ delta: { role: 'assistant', content: '', tool_calls: [{ index: 0, id: `w${i}`, type: 'function', function: { name: 'file_write', arguments: JSON.stringify({ path, content: `/* ${path} */` }) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
])

beforeEach(() => {
  bodies = []
  _resetCreditLedger()
  registerBuiltinTools(toolRegistry)
  __resetRunStopsForTests()
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useAgentTaskStore.setState({ byConv: {} })
  useAgentLoopStore.setState({ loops: {} })
  useGenerationStore.setState({ generating: {}, aborters: {}, runs: {} })
  useAgentModeStore.setState({ agentModeActive: {}, workspaces: {}, workspaceSlugs: {} })
  useTodoStore.setState({ byConversation: {}, updatedAt: {} })
  useToolAuditStore.setState({ entries: {} })
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appMode: 'cloud', cavemanMode: 'off', thinkingEnabled: false } })
  useProviderStore.setState((s) => ({ providers: { ...s.providers, 'lu-cloud': { ...s.providers['lu-cloud'], enabled: true } } }))
  useModelStore.setState({ models: [], activeModel: MODEL })
  // Writes go through without a card, as with "allow" for the file tools.
  usePermissionStore.getState().setGlobalPermission('filesystem', 'auto')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/chat/completions')) {
      bodies.push(JSON.parse(String(init?.body ?? '{}')))
      if (bodies.length > 12) throw new Error('the run did not stop')
      const next = script[bodies.length - 1] ?? text('All files are written and the game runs.')
      return next(bodies.length)
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => vi.restoreAllMocks())

async function run() {
  const convId = useChatStore.getState().createConversation(MODEL, '')
  useChatStore.getState().setActiveConversation(convId)
  const { result } = renderHook(() => useAgentChat())
  await act(async () => {
    await result.current.sendAgentMessage(ORDER)
  })
  const answer = useChatStore.getState().conversations.find((c) => c.id === convId)!.messages.filter((m) => m.role === 'assistant').at(-1)!
  return answer
}

const sentSteers = (steer: string) =>
  Math.max(0, ...bodies.map((b) => b.messages.filter((m) => m.role === 'user' && m.content === steer).length))
const writesRun = (answer: { agentBlocks?: Array<{ toolCall?: { toolName?: string } }> }) =>
  (answer.agentBlocks ?? []).filter((b) => b.toolCall?.toolName === 'file_write').length

describe('A135: a write in between does not make the run forget its work', () => {
  it('the run of the report: write, announce, write, announce, write. Both announcements get their push', { timeout: 30_000 }, async () => {
    script = [
      write('index.html'),
      text('index.html is written.\n\nSTAGE 1 CONTINUED: CSS styling'),
      write('style.css'),
      text('style.css is written.\n\nSTAGE 2 CONTINUED: game logic'),
      write('game.js'),
      text('All three files are written. Open index.html to play.'),
    ]
    const answer = await run()
    expect(sentSteers(ANNOUNCEMENT_CONTINUE_STEER)).toBe(2)
    expect(writesRun(answer)).toBe(3)
    expect(bodies).toHaveLength(6)
    expect(answer.content).toContain('Open index.html to play')
  })

  it('write, then a round that only thinks with Think off: one push to go on, not the end', { timeout: 30_000 }, async () => {
    script = [
      write('index.html'),
      thinkOnly('Now the CSS. I should write style.css with the colors of the pieces.'),
      write('style.css'),
      text('Both files are written. Open index.html to play.'),
    ]
    const answer = await run()
    expect(sentSteers(REASONING_CONTINUE_STEER)).toBe(1)
    expect(writesRun(answer)).toBe(2)
    expect(answer.content).toContain('Open index.html to play')
  })

  // llama.cpp #20809, the LU Engine with Qwen templates: the whole turn, call
  // included, comes back as reasoning. With Think off that reasoning was thrown
  // away before the recovery read it, so the call never ran and the run ended.
  it('a call that arrives in the reasoning channel runs with Think off too', { timeout: 30_000 }, async () => {
    script = [
      thinkOnly('I will write the page first.\n<tool_call>\n{"name": "file_write", "arguments": {"path": "index.html", "content": "<html></html>"}}\n</tool_call>'),
      text('The game is in index.html. Open it to play.'),
    ]
    const answer = await run()
    expect(writesRun(answer)).toBe(1)
    expect(answer.content).toContain('Open it to play')
  })

  it('NEGATIVE CONTROL: a model that only keeps announcing gets two pushes and then the run ends', { timeout: 30_000 }, async () => {
    script = [
      write('index.html'),
      text('STAGE 1 CONTINUED: CSS styling'),
      text('STAGE 1 CONTINUED: CSS styling'),
      text('STAGE 1 CONTINUED: CSS styling'),
    ]
    await run()
    expect(sentSteers(ANNOUNCEMENT_CONTINUE_STEER)).toBe(1)
    expect(bodies.length).toBeLessThanOrEqual(4)
  })

  it('NEGATIVE CONTROL: a finished answer after a write ends the run at once', { timeout: 30_000 }, async () => {
    script = [write('index.html'), text('The game is in index.html. Open it to play.')]
    await run()
    expect(bodies).toHaveLength(2)
    expect(sentSteers(ANNOUNCEMENT_CONTINUE_STEER)).toBe(0)
    expect(sentSteers(REASONING_CONTINUE_STEER)).toBe(0)
  })
})
