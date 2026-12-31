/**
 * GH #494: auto-compaction failed again and again with `unusable / cut-off`
 * on the user's own OpenAI-compatible provider with a reasoning model.
 *
 * Such a server does not say that its model reasons (the `think` field of the
 * model list is LU Cloud's own), it may ignore or refuse `reasoning_effort`,
 * and the reasoning is paid from the same `max_tokens` as the record. The
 * call allowed 1,500 tokens for both, so the record ended in the middle.
 *
 * Real here: the provider client over HTTP, runCompactSummary, the store and
 * the auto trigger. Stood in for: only the server, a small HTTP program that
 * reasons in every shape such servers use and enforces its window.
 *
 * Run: npx vitest run src/lib/__tests__/compact-model-that-thinks-anyway-494.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { runCompactSummary } from '../compact-run'
import { maybeAutoCompact, recentAutoFailure } from '../run-compact-command'
import { applyStoredCompaction, renderCompactSummary } from '../compact-summary'
import { estimateTokens } from '../context-compaction'
import { useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useChatStore } from '../../stores/chatStore'

/** Where the reasoning stands in the reply. */
type Shape = 'field' | 'tags' | 'closer-only' | 'plain'
/** What the server makes of `reasoning_effort`. */
type Effort = 'ignores' | 'refuses' | 'honours'

interface Body { max_tokens?: number; reasoning_effort?: string; messages: Array<{ content: string }> }

let shape: Shape = 'field'
let effort: Effort = 'ignores'
/** Tokens of reasoning, from the size of the prompt. */
let thinks: (promptTokens: number) => number = () => 3000
/** The server's own context window, and its limit for one answer. */
let serverWindow = 65_536
let answerLimit = Infinity
let requests: Array<{ maxTokens: number; promptTokens: number; effort?: string; status: number; finish?: string }> = []

const tokens = (text: string) => Math.ceil(text.length / 4)

/** The record this model writes: it names every marker it was shown. */
function recordOf(prompt: string): string {
  const seen = [...new Set(prompt.match(/MARK-\d+/g) ?? [])]
  return [
    'TASK', 'Port the importer to the streaming reader.', '',
    'USER REQUESTS', '"port the importer, keep the public API"', '',
    'PROGRESS', '- the importer reads in chunks now', '',
    'DECISIONS', '- chunks instead of whole files, because of memory', '',
    'FILES', '- src/import/index.ts changed', '',
    'FACTS', `- ${seen.join(' ')}`, '',
    'OPEN', '- run the whole test suite', '- next: port src/import/csv.ts',
  ].join('\n')
}

/** Reasoning as such models write it, with a first draft of the record in it. */
function reasoning(count: number): string {
  const draft = `Let me draft it.\n${['TASK', 'USER REQUESTS', 'PROGRESS', 'DECISIONS', 'FILES', 'FACTS', 'OPEN'].map((h) => `${h}\nnot sure yet`).join('\n\n')}\n\n`
  const line = 'Hmm, the user wants a record, so I go through the turns one by one. '
  return `${draft}${line.repeat(Math.ceil((count * 4) / line.length))}`.slice(0, count * 4)
}

let server: Server
beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        // Like most servers: the model has a name and nothing about thinking.
        res.end(JSON.stringify({ data: [{ id: 'own-reasoner', object: 'model' }] }))
        return
      }
      const body = JSON.parse(raw) as Body
      const prompt = body.messages.map((m) => m.content).join('\n')
      const promptTokens = tokens(prompt)
      const max = body.max_tokens ?? 4096
      const refuse = (message: string) => {
        requests.push({ maxTokens: max, promptTokens, effort: body.reasoning_effort, status: 400 })
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message } }))
      }
      if (effort === 'refuses' && body.reasoning_effort) return refuse('invalid value for reasoning effort')
      if (max > answerLimit) return refuse(`max_tokens is too large: this model writes at most ${answerLimit} tokens`)
      if (promptTokens + max > serverWindow) return refuse('the request is longer than the context window')

      const off = effort === 'honours' && body.reasoning_effort === 'none'
      const thought = off ? '' : reasoning(thinks(promptTokens))
      const record = recordOf(prompt)
      const parts: Array<{ content?: string; reasoning_content?: string }> = []
      if (!thought) parts.push({ content: record })
      else if (shape === 'field') parts.push({ reasoning_content: thought }, { content: record })
      else if (shape === 'tags') parts.push({ content: `<think>${thought}</think>\n${record}` })
      else if (shape === 'closer-only') parts.push({ content: `${thought}</think>\n${record}` })
      else parts.push({ content: `${thought}\n\n${record}` })

      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = (delta: object, finish: string | null) =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      let left = max * 4
      let finish = 'stop'
      for (const part of parts) {
        const [key, text] = Object.entries(part)[0]
        const out = text.slice(0, left)
        for (let i = 0; i < out.length; i += 2000) send({ [key]: out.slice(i, i + 2000) }, null)
        left -= out.length
        if (out.length < text.length) { finish = 'length'; break }
      }
      requests.push({ maxTokens: max, promptTokens, effort: body.reasoning_effort, status: 200, finish })
      send({}, finish)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
})
afterAll(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections() }))

/** A name of its own per test: what LU learned about a model stays for the session. */
let nr = 0
let MODEL = ''

beforeEach(() => {
  requests = []
  shape = 'field'
  effort = 'ignores'
  thinks = () => 3000
  serverWindow = 65_536
  answerLimit = Infinity
  MODEL = `openai::own-reasoner-${nr++}`
  useProviderStore.getState().setProviderConfig('openai', {
    enabled: true, name: 'My server', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, isLocal: false, managed: false,
  })
  useSettingsStore.getState().updateSettings({ autoCompact: true, autoCompactThreshold: 0.55 })
})

/** `count` turns of about `chars` characters, each with a marker of its own. */
function talk(count: number, chars = 1500) {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `MARK-${i} ${'the importer reads one more file here. '.repeat(Math.ceil(chars / 39))}`,
  }))
}

function expectRecord(r: Awaited<ReturnType<typeof runCompactSummary>>) {
  expect(r, JSON.stringify(requests)).toMatchObject({ ok: true })
  expect(r.summary.task).toBe('Port the importer to the streaming reader.')
  expect(r.summary.open).toContain('next: port src/import/csv.ts')
  const rendered = renderCompactSummary(r.summary)
  expect(rendered).not.toContain('Hmm, the user wants')
  expect(rendered).not.toContain('Let me draft it')
  expect(rendered).not.toContain('not sure yet')
}

describe('#494: a reasoning model on the user\'s own server writes the record', () => {
  const shapes: Shape[] = ['field', 'tags', 'closer-only', 'plain']
  const efforts: Effort[] = ['ignores', 'refuses', 'honours']
  it.each(shapes.flatMap((s) => efforts.map((e) => [s, e] as const)))('reasoning as %s, the server %s the effort field', async (s, e) => {
    shape = s
    effort = e
    expectRecord(await runCompactSummary({ turns: talk(30), activeModel: MODEL, window: 65_536 }))
  })

  it.each(shapes)('reasoning as %s, far more of it than usual', async (s) => {
    shape = s
    thinks = () => 14_000
    expectRecord(await runCompactSummary({ turns: talk(30), activeModel: MODEL, window: 65_536 }))
  })

  it('what the model needed is known the next time, one request is enough', async () => {
    thinks = () => 14_000
    expectRecord(await runCompactSummary({ turns: talk(30), activeModel: MODEL, window: 65_536 }))
    requests = []
    expectRecord(await runCompactSummary({ turns: talk(30), activeModel: MODEL, window: 65_536 }))
    expect(requests).toHaveLength(1)
  })

  it('a model that does not think: one request, as before', async () => {
    thinks = () => 0
    expectRecord(await runCompactSummary({ turns: talk(30), activeModel: MODEL, window: 65_536 }))
    expect(requests).toHaveLength(1)
  })
})

describe('#494: every request stays inside the window', () => {
  it.each([16_384, 32_768, 65_536])('%i tokens', async (window) => {
    serverWindow = window
    thinks = (p) => Math.floor(p / 2)
    expectRecord(await runCompactSummary({ turns: talk(120), activeModel: MODEL, window }))
    expect(requests.filter((r) => r.promptTokens + r.maxTokens > window)).toEqual([])
  })

  it('a server that allows only short answers still gets a request it takes', async () => {
    answerLimit = 4096
    thinks = () => 2000
    expectRecord(await runCompactSummary({ turns: talk(30), activeModel: MODEL, window: 65_536 }))
  })
})

describe('#494: a history too long for one request goes in parts', () => {
  it('nothing of the middle is left out', async () => {
    const turns = talk(120, 1500)
    const r = await runCompactSummary({ turns, activeModel: MODEL, window: 65_536 })
    expectRecord(r)
    for (let i = 0; i < 120; i++) expect(r.summary.facts, `MARK-${i}`).toMatch(new RegExp(`MARK-${i}\\b`))
  })

  it('a model that thinks longer the more it reads gets smaller parts', async () => {
    // Half a window of reasoning on a full part: only a smaller part helps.
    thinks = (p) => Math.floor(p * 1.6)
    serverWindow = 32_768
    expectRecord(await runCompactSummary({ turns: talk(60), activeModel: MODEL, window: 32_768 }))
  })

  it('a model that never stops thinking ends the attempt after a few requests', async () => {
    thinks = () => 1_000_000
    const r = await runCompactSummary({ turns: talk(120), activeModel: MODEL, window: 65_536 })
    expect(r).toMatchObject({ ok: false, reason: 'unusable' })
    expect(requests.length).toBeLessThanOrEqual(4)
  })
})

describe('#494: the long chat that is already over the threshold', () => {
  function chat(count: number) {
    const id = useChatStore.getState().createConversation(MODEL, '')
    talk(count, 1500).forEach((m, i) => useChatStore.getState().addMessage(id, {
      id: `${id}-${i}`, role: m.role as 'user' | 'assistant', content: m.content, timestamp: i,
    }))
    return id
  }
  const conv = (id: string) => useChatStore.getState().conversations.find((c) => c.id === id)!

  it.each<Shape>(['field', 'tags', 'closer-only', 'plain'])('is compacted, reasoning as %s', async (s) => {
    shape = s
    const id = chat(140)
    const before = conv(id).messages.length
    const record = await maybeAutoCompact({ conversationId: id, activeModel: MODEL, window: 65_536, windowIsTrue: true })
    expect(record, JSON.stringify(requests)).not.toBeNull()
    expect(record?.summary).toContain('next: port src/import/csv.ts')
    expect(record?.summary).not.toContain('Hmm, the user wants')
    expect(conv(id).messages).toHaveLength(before)
    const sent = applyStoredCompaction(conv(id).messages, conv(id).compactions).messages
    const size = sent.reduce((n, m) => n + estimateTokens(m.content), 0)
    expect(size).toBeLessThan(65_536 * 0.55)
  })

  it('fails once without losing a turn, and says what to do next', async () => {
    thinks = () => 1_000_000
    const id = chat(140)
    const before = conv(id).messages.map((m) => m.content)
    expect(await maybeAutoCompact({ conversationId: id, activeModel: MODEL, window: 65_536, windowIsTrue: true })).toBeNull()
    const after = conv(id).messages
    expect(after.slice(0, before.length).map((m) => m.content)).toEqual(before)
    expect(conv(id).compactions ?? []).toHaveLength(0)
    expect(recentAutoFailure(after)).toBe(true)
    expect(after.at(-1)?.content).toMatch(/Your message is sent without a summary/)
    expect(after.at(-1)?.content).toMatch(/another model/)
  })
})
