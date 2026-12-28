/**
 * GH #334: "Preparing to write 102 kB" for a file of 23.8 KB. The line counted
 * the call as it travels, where every quote, line break and backslash is
 * escaped (`\"`, `\n`, `\\`, `\u00fc`). It now counts what the tool gets.
 *
 * Run: npx vitest run src/api/__tests__/the-size-of-a-call-is-the-size-of-the-file-334.test.ts
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { OpenAIProvider } from '../providers/openai-provider'
import { AnthropicProvider } from '../providers/anthropic-provider'
import type { ChatStreamChunk } from '../providers/types'
import { toolProgressActivity } from '../../stores/runActivityStore'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const FILE = 'print("a\\tb")\n\n"""C:\\\\dir\\\\"""\n\t\t\n'.repeat(300)
/** Every escape a server may send, ü as \u00fc included. */
const ARGS = JSON.stringify({ path: 'server.py', content: FILE + 'ü'.repeat(500) }).replace(/ü/g, '\\u00fc')
const WANT = ARGS.length - (JSON.stringify(FILE).length - 2 - FILE.length) - 500 * 5

function pieces(size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < ARGS.length; i += size) out.push(ARGS.slice(i, i + size))
  return out
}

async function lastSize(gen: AsyncGenerator<ChatStreamChunk>): Promise<number> {
  let last = -1
  for await (const c of gen) if (c.toolProgress) last = c.toolProgress.argsChars
  return last
}

const openai = (size: number) => {
  const body = pieces(size).map((arguments_, i) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...(i === 0 ? { id: 'c1' } : {}), function: { ...(i === 0 ? { name: 'file_write' } : {}), arguments: arguments_ } }] } }] })}\n\n`).join('')
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(`${body}data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n`, { status: 200 }))
  return new OpenAIProvider({ id: 'openai', name: 'T', enabled: true, baseUrl: 'https://api.test.com/v1', apiKey: 'k', isLocal: false })
    .chatStream('m', [{ role: 'user', content: 'x' }])
}

const anthropic = (size: number) => {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const body = ev('message_start', { message: { id: 'm', usage: { input_tokens: 1, output_tokens: 0 } } })
    + ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 't1', name: 'file_write' } })
    + pieces(size).map((partial_json) => ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json } })).join('')
    + ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }) + ev('message_stop', {})
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })))
  return new AnthropicProvider({ id: 'anthropic', name: 'A', enabled: true, baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-test', isLocal: false })
    .chatStream('claude-sonnet-4-20250514', [{ role: 'user', content: 'x' }])
}

describe('GH #334: the size shown while a call is written', () => {
  // 1, 3 and 7 cut through the middle of an escape.
  it.each([1, 3, 7, 4096])('counts what the tool gets, in pieces of %i characters', async (size) => {
    expect(await lastSize(openai(size))).toBe(WANT)
    expect(await lastSize(anthropic(size))).toBe(WANT)
  })

  it('the line names the size of the file, not of the escaped call', async () => {
    const shown = toolProgressActivity({ name: 'file_write', argsChars: await lastSize(openai(50)) })
    expect(shown.detail).toBe(`${Math.floor((FILE.length + 500 + '{"path":"server.py","content":""}'.length) / 1024)} kB`)
  })
})
