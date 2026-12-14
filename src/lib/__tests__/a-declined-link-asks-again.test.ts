/**
 * A no on the address card never becomes a yes (3.1.8).
 *
 * Only a web tool's successful answer counts as "stood in a web result".
 * Before, every stored web tool result counted, the gate's own refusal
 * included, and that refusal names the address it refused. So the second try
 * at a declined address opened it without a card.
 *
 * And a no holds for the site until the user's next message, as a no in the
 * LU browser holds for the run (C53, lib/browser-said-no.ts). Bypass asks
 * nothing and stays as it was.
 *
 * Run: npx vitest run src/lib/__tests__/a-declined-link-asks-again.test.ts
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { guardWebUrl, webResultCounts } from '../web-url-provenance'
import { useWebUrlConfirmStore } from '../../stores/webUrlConfirmStore'
import { useChatStore } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { AgentRunContext } from '../../api/agent-context'
import type { ToolCallStatus } from '../../types/agent-mode'

const URL_A = 'https://probe-one.example/page?q=1'
const REFUSED = `Error: The user did not allow opening ${URL_A}. Only open addresses the user gave or that appeared in web results of this conversation.`

let n = 0
const run = (conversationId: string, token = `run-${++n}`, mode?: string) =>
  ({ conversationId, toolCallId: `t-${++n}`, token, mode } as unknown as AgentRunContext)

/** One conversation: the user's words and the stored web tool calls. */
function seed(conversationId: string, calls: { toolName: string; status: ToolCallStatus; result: string }[]) {
  useChatStore.setState({
    conversations: [
      {
        id: conversationId,
        title: 't',
        createdAt: 1,
        updatedAt: 1,
        messages: [
          { id: 'u1', role: 'user', content: 'Find me a recipe', timestamp: 1 },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            timestamp: 2,
            agentBlocks: [{
              id: 'b1',
              phase: 'tool_call',
              content: '',
              timestamp: 2,
              toolCalls: calls.map((c, i) => ({ id: `c${i}`, toolName: c.toolName, args: {}, status: c.status, result: c.result, timestamp: 2 })),
            }],
          },
        ],
      },
    ],
  } as never)
}

beforeEach(() => {
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, webStrictUrls: true } }))
})

afterEach(() => {
  vi.restoreAllMocks()
  useWebUrlConfirmStore.setState({ queue: [] })
})

describe('what counts as a web result', () => {
  it('a successful answer counts, a refusal, an error, a no and a running call do not', () => {
    expect(webResultCounts({ status: 'completed', result: `Page text\nLinks:\n[L1] x → ${URL_A}` })).toBe(true)
    expect(webResultCounts({ status: 'cached', result: `1. Result\n   ${URL_A}` })).toBe(true)
    expect(webResultCounts({ status: 'failed', result: REFUSED })).toBe(false)
    expect(webResultCounts({ status: 'completed', result: REFUSED })).toBe(false)
    expect(webResultCounts({ status: 'completed', result: `Error: ${URL_A} was not given by the user and did not appear in a web result of this conversation, so it was not opened.` })).toBe(false)
    expect(webResultCounts({ status: 'completed', result: `Error: web_fetch got HTTP 404 for ${URL_A}` })).toBe(false)
    expect(webResultCounts({ status: 'completed', result: `The user said no to: open ${URL_A}. Do not try it another way.` })).toBe(false)
    expect(webResultCounts({ status: 'rejected', result: `1. Result\n   ${URL_A}` })).toBe(false)
    expect(webResultCounts({ status: 'running', result: `1. Result\n   ${URL_A}` })).toBe(false)
    expect(webResultCounts({ status: 'completed' })).toBe(false)
  })
})

describe('a declined address asks again on the next try', () => {
  it('the stored refusal does not let the same address through (before the fix it opened without a card)', async () => {
    seed('c-no-1', [{ toolName: 'browser_open', status: 'failed', result: REFUSED }])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    expect(await guardWebUrl(URL_A, 'browser_open', run('c-no-1'))).toMatch(/did not allow/)
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('also when a surface stored the refusal as completed, and also for web_fetch', async () => {
    seed('c-no-2', [{ toolName: 'web_fetch', status: 'completed', result: REFUSED }])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    await guardWebUrl(URL_A, 'web_fetch', run('c-no-2'))
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('an error or a no that names the address does not let it through either', async () => {
    seed('c-no-3', [
      { toolName: 'web_fetch', status: 'failed', result: `Error: web_fetch got HTTP 404 for ${URL_A}` },
      { toolName: 'browser_click', status: 'completed', result: `The user said no to: open ${URL_A}. Do not try it another way; ask the user what they want instead.` },
      { toolName: 'browser_open', status: 'completed', result: `Error: ${URL_A} was not given by the user and did not appear in a web result of this conversation, so it was not opened.` },
    ])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    await guardWebUrl(URL_A, 'browser_open', run('c-no-3'))
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('variants of the declined address ask too: slash, case of the host, http, other path, other query', async () => {
    seed('c-no-4', [{ toolName: 'browser_open', status: 'failed', result: REFUSED }])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    const variants = [
      'https://probe-one.example/page/?q=1',
      'https://PROBE-ONE.example/page?q=1',
      'http://probe-one.example/page?q=1',
      'https://probe-one.example/other',
      'https://probe-one.example/page?q=2',
    ]
    for (const v of variants) await guardWebUrl(v, 'browser_open', run('c-no-4'))
    expect(ask).toHaveBeenCalledTimes(variants.length)
  })

  it('NEGATIVE CONTROL: an address of a successful web answer still opens without a card', async () => {
    seed('c-no-5', [{ toolName: 'web_search', status: 'completed', result: `1. A recipe\n   ${URL_A}` }])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask')
    expect(await guardWebUrl(URL_A, 'browser_open', run('c-no-5'))).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('a no holds for the site until the next message', () => {
  it('in the same run the site is refused without a second card, the next run asks again', async () => {
    seed('c-run-1', [])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    const r1 = run('c-run-1', 'turn-1')
    expect(await guardWebUrl(URL_A, 'browser_open', r1)).toMatch(/did not allow/)
    expect(await guardWebUrl(URL_A, 'browser_open', r1)).toMatch(/did not allow/)
    expect(await guardWebUrl('https://probe-one.example/elsewhere?d=2', 'web_fetch', r1)).toMatch(/did not allow/)
    expect(ask).toHaveBeenCalledTimes(1)
    // Another site in the same run still gets its own card.
    await guardWebUrl('https://probe-two.example/', 'browser_open', r1)
    expect(ask).toHaveBeenCalledTimes(2)
    // The user's next message is a new run: the card comes again.
    await guardWebUrl(URL_A, 'browser_open', run('c-run-1', 'turn-2'))
    expect(ask).toHaveBeenCalledTimes(3)
  })

  it('a yes after a no in a later run opens it, as before', async () => {
    seed('c-run-2', [{ toolName: 'browser_open', status: 'failed', result: REFUSED }])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(true)
    expect(await guardWebUrl(URL_A, 'browser_open', run('c-run-2', 'turn-3'))).toBeNull()
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('Bypass stays as it was: no card, and an earlier no of the run does not stop it', async () => {
    seed('c-run-3', [])
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    await guardWebUrl(URL_A, 'browser_open', run('c-run-3', 'turn-4'))
    expect(ask).toHaveBeenCalledTimes(1)
    expect(await guardWebUrl(URL_A, 'browser_open', run('c-run-3', 'turn-4', 'bypass'))).toBeNull()
    expect(await guardWebUrl('https://probe-three.example/x', 'browser_open', run('c-run-3', 'turn-5', 'bypass'))).toBeNull()
    expect(ask).toHaveBeenCalledTimes(1)
  })
})
