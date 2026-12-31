import { resolveMessageAttachments } from '../../lib/chat-attachments'
/**
 * Anthropic Provider — Claude API
 *
 * Uses the Anthropic Messages API which has a different format from OpenAI:
 * - System prompt is a separate `system` param, not a message
 * - SSE events use `event: content_block_delta` format
 * - Tool calling uses `tool_use` content blocks
 * - No /models endpoint — model list is hardcoded
 */

import { markAsked, mayDropAField } from '../../lib/refused-request'
import type {
  ProviderClient, ProviderModel, ProviderConfig, ChatMessage, ChatOptions,
  ChatStreamChunk, ToolCall, ToolDefinition,
} from './types'
import { ProviderError } from './types'
import { userTurnFirst } from './normalize-system'
import { parseSSEWithEvents } from '../sse'
import { idleAbortGuard, isStreamIdleTimeout } from '../stream-idle'
import { sendWithTransientRetry } from './retry'
import { parseRetryAfter } from '../../lib/http-status'
import { requestLimitMessage } from '../../lib/request-limit'
import { thinkBudgetForRequest, ANTHROPIC_MIN_THINK_BUDGET } from '../../lib/think-budget'
import {
  localFetch, localFetchStream, isPrivateOrLanHost, isDirectFetchAllowed,
  hostnameOf, ensureProxyAllowsHost,
} from '../backend'
import {
  parseAnthropicStreamEvent, parseAnthropicMessageResponse, keyForUnindexedBlock,
  isRecord, prop, asString,
} from './wire'
import {
  isLocalTransportFailure, localBackendUnreachableMessage, remoteBackendUnreachableMessage,
} from '../../lib/local-backend-transport'

// ── Anthropic API Types ────────────────────────────────────────
//
// Incoming shapes and their checked parsers live in ./wire. They used to be
// declared here and asserted onto `parseSSEWithEvents<T>` / `res.json()`,
// which is how `delta` ended up read through four separate `as any` casts in
// the stream loop below: the declared `delta` had no `stop_reason`, so the one
// place that needs it had to lie about the type to get at it.

// ── Known Claude models ────────────────────────────────────────

const CLAUDE_MODELS: ProviderModel[] = [
  { id: 'claude-opus-4-20250514', name: 'Claude Opus 4', provider: 'anthropic', providerName: 'Anthropic', contextLength: 200000, supportsTools: true, supportsVision: true },
  { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', provider: 'anthropic', providerName: 'Anthropic', contextLength: 200000, supportsTools: true, supportsVision: true },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', provider: 'anthropic', providerName: 'Anthropic', contextLength: 200000, supportsTools: true, supportsVision: true },
]

// ── Prompt caching (2.6.6 A8) ──────────────────────────────────
//
// Prompt caching is GA on `anthropic-version: 2023-06-01`, the version this
// provider already pins. The old opt-in `anthropic-beta:
// prompt-caching-2024-07-31` is no longer required and is NOT sent: an
// unknown beta value is a needless failure surface on the proxies people
// front this provider with (LiteLLM, claude-relay-server, opencode-zen).
//
// The API allows at most 4 breakpoints per request. We place at most 3, in
// render order (tools → system → messages):
//   1. the last tool definition  → caches [tools]
//   2. the system block          → caches [tools + system]
//   3. the last STABLE message   → caches [tools + system + settled history]
// Layered on purpose: when the system prompt moves, the tools prefix still
// reads from cache.
//
// "Stable" means the youngest message the NEXT request will send unchanged,
// so the current turn's message is deliberately skipped. Marking it would
// write a fresh entry on every step and never read one back, because A1
// decay and A3 compaction still rewrite the tail of the history.

// ── Request shapes (what we SEND) ──────────────────────────────

/** Any request block may carry a cache breakpoint — see applyCacheControl. */
export interface CacheControlled {
  cache_control?: { type: 'ephemeral' }
}

export interface AnthropicTextBlock extends CacheControlled {
  type: 'text'
  text: string
}
export interface AnthropicImageBlock extends CacheControlled {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string }
}
export interface AnthropicToolUseBlock extends CacheControlled {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}
export interface AnthropicToolResultBlock extends CacheControlled {
  type: 'tool_result'
  tool_use_id: string
  content: string
}

export type AnthropicRequestBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock

export interface AnthropicRequestMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicRequestBlock[]
}

export interface AnthropicToolSpec extends CacheControlled {
  name: string
  description: string
  input_schema: ToolDefinition['function']['parameters']
}

/**
 * A /v1/messages body under construction.
 *
 * Every optional field here is one that some code path adds and another
 * deletes again (`thinking` on the 400-retry, the three sampling knobs when
 * thinking turns on). Under the old `Record<string, any>` a misspelt key in
 * either direction compiled: the field would simply never be added, or never
 * removed, and the request would go out wrong with nothing to notice it.
 */
export interface MessagesBody {
  model: string
  messages: AnthropicRequestMessage[]
  max_tokens: number
  stream?: boolean
  /** A plain string until applyCacheControl promotes it to a cached block. */
  system?: string | AnthropicTextBlock[]
  temperature?: number
  top_p?: number
  top_k?: number
  tools?: AnthropicToolSpec[]
  thinking?: { type: 'enabled'; budget_tokens: number }
}

/** The init every transport in this file accepts: plain `fetch`, and the two
 *  proxy-aware helpers in backend.ts. */
interface MessagesRequestInit {
  method: string
  headers: Record<string, string>
  body: string
  signal?: AbortSignal
}

const CACHE_CONTROL = { type: 'ephemeral' } as const

// ── Extended Thinking budget ───────────────────────────────────
/** Upper bound for the reasoning budget. The model may use less. */
const DEFAULT_THINKING_BUDGET = 5000
/** Room the answer itself keeps on top of the reasoning budget. */
const MIN_ANSWER_TOKENS = 2048

/** A message content as blocks, so a marker has something to ride on. */
function asContentBlocks(content: string | AnthropicRequestBlock[]): AnthropicRequestBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content
}

/**
 * Stamp the three ephemeral breakpoints onto a finished request body. Called
 * from both request paths (chatStream and chatWithTools) after the body is
 * fully built, so vision, tool and plain-text variants all carry the markers.
 */
function applyCacheControl(body: MessagesBody): void {
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    body.tools[body.tools.length - 1].cache_control = { ...CACHE_CONTROL }
  }

  if (typeof body.system === 'string' && body.system) {
    body.system = [{ type: 'text', text: body.system, cache_control: { ...CACHE_CONTROL } }]
  }

  const messages = body.messages
  if (messages.length >= 2) {
    const stable = messages[messages.length - 2]
    const blocks = asContentBlocks(stable.content)
    stable.content = blocks
    const lastBlock = blocks[blocks.length - 1]
    if (lastBlock) lastBlock.cache_control = { ...CACHE_CONTROL }
  }
}

// ── Provider Implementation ────────────────────────────────────

export class AnthropicProvider implements ProviderClient {
  readonly id = 'anthropic' as const

  private readonly config: ProviderConfig

  constructor(config: ProviderConfig) {
    this.config = config
  }

  private get baseUrl(): string {
    return this.config.baseUrl.replace(/\/+$/, '')
  }

  /**
   * Bug O — v2.4.7. When users point the Anthropic provider at a proxy
   * (claude-relay-server, LiteLLM, opencode-zen, etc.) they sometimes
   * configure the baseUrl with `/v1` already included. Pre-v2.4.7 we always
   * appended `/v1/messages`, producing `https://proxy.example/v1/v1/messages`
   * which 404s silently. Strip a trailing `/v1` so users can paste whichever
   * shape their proxy docs use.
   */
  private messagesUrl(): string {
    const base = this.baseUrl
    if (/\/v1$/i.test(base)) {
      return `${base}/messages`
    }
    return `${base}/v1/messages`
  }

  private get headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.config.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    }
  }

  /**
   * A backend on this machine or on the LAN, declared by the preset
   * (`config.isLocal`) or read off the host. It does not decide the transport,
   * it decides which sentence a dead endpoint gets: telling somebody to start a
   * server only makes sense when the server is theirs to start.
   */
  private get isLanBackend(): boolean {
    return this.config.isLocal === true || isPrivateOrLanHost(hostnameOf(this.baseUrl))
  }

  /**
   * Transport decision, same rule the OpenAI provider uses.
   *
   * This provider explicitly supports a custom baseUrl (claude-relay-server,
   * LiteLLM, opencode-zen, see messagesUrl above), and then always issued a
   * raw webview fetch. In the packaged app that request never leaves the
   * webview: the pinned CSP lists api.anthropic.com and nothing else, and a
   * self-hosted relay adds CORS on top. So the one configuration the code went
   * out of its way to support was the one that could not work. Every LAN
   * address, and anything else the CSP does not name, takes the Rust proxy
   * instead; api.anthropic.com itself keeps its direct fetch, unchanged.
   */
  private get useLocalProxy(): boolean {
    return this.isLanBackend || !isDirectFetchAllowed(hostnameOf(this.baseUrl))
  }

  /**
   * One POST to /v1/messages, over whichever transport this endpoint needs,
   * with the throttle retry around it (providers/retry.ts — request only,
   * never around a stream that has already started).
   */
  private async send(
    body: MessagesBody,
    signal: AbortSignal | undefined,
    streaming: boolean,
  ): Promise<Response> {
    const proxied = this.useLocalProxy
    if (proxied) await ensureProxyAllowsHost(this.baseUrl)
    const fetcher: (url: string, init: MessagesRequestInit) => Promise<Response> =
      proxied ? (streaming ? localFetchStream : localFetch) : fetch
    return sendWithTransientRetry(
      () => fetcher(this.messagesUrl(), {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal,
      }),
      { signal },
    )
  }

  /**
   * Extended Thinking, built to the API's constraints instead of against them.
   *
   * Two of them were violated at once, so this feature could only ever produce
   * a 400: `budget_tokens` has to be strictly SMALLER than `max_tokens` (the
   * budget is carved out of it), and 5000 was sent against a 4096 default; and
   * `temperature` / `top_p` / `top_k` may not be sent at all while thinking is
   * on, which the sampling defaults above did on every turn. The retry below
   * then dropped `thinking` and succeeded, which is why nobody saw a failure —
   * it just meant Extended Thinking has never once run, at the price of a full
   * extra request per Anthropic turn. (useChat injects a `<think>` prompt for
   * non-Ollama models, so the UI still showed a thinking block.)
   *
   * The budget stays under half the ceiling so a user who lowered Max Tokens
   * still gets an answer and not only reasoning, and never drops below the
   * 1024 the API requires.
   */
  private applyThinking(body: MessagesBody, options?: ChatOptions): void {
    if (options?.thinking !== true) return

    const ceiling = body.max_tokens
    // Think budget (D12): the user's own count wins over the automatic one,
    // raised to the API minimum. Auto (0) keeps the rule above unchanged.
    const wish = thinkBudgetForRequest(options.thinking, options.thinkingBudget)
    const budget = wish !== undefined
      ? Math.max(ANTHROPIC_MIN_THINK_BUDGET, wish)
      : Math.max(ANTHROPIC_MIN_THINK_BUDGET, Math.min(DEFAULT_THINKING_BUDGET, Math.floor(ceiling / 2)))
    body.thinking = { type: 'enabled', budget_tokens: budget }
    // max_tokens covers thinking AND the answer, so it must have room for both.
    body.max_tokens = Math.max(ceiling, budget + MIN_ANSWER_TOKENS)
    delete body.temperature
    delete body.top_p
    delete body.top_k
  }

  async *chatStream(
    model: string,
    messages: ChatMessage[],
    options?: ChatOptions,
  ): AsyncGenerator<ChatStreamChunk> {
    messages = await resolveMessageAttachments(messages)
    const { system, anthropicMessages } = this.convertMessages(messages)

    const body: MessagesBody = {
      model,
      messages: anthropicMessages,
      max_tokens: options?.maxTokens && options.maxTokens > 0 ? options.maxTokens : 4096,
      stream: true,
    }

    if (system) body.system = system
    // The Messages API takes 0 to 1 and answers anything above with a 400 (A33).
    if (options?.temperature !== undefined) body.temperature = Math.min(1, options.temperature)
    if (options?.topP !== undefined) body.top_p = options.topP
    if (options?.topK !== undefined) body.top_k = options.topK
    // Claude Extended Thinking (Sonnet 3.7+, Opus 4). Opt-in: only when the
    // user actually toggled Thinking ON. Default stays OFF, so toggle OFF
    // simply omits the field. See applyThinking for the API constraints it
    // has to satisfy — and used to violate.
    this.applyThinking(body, options)

    // Streaming tool turn (same conversion as chatWithTools below). The
    // stream parser already accumulates tool_use blocks via input_json_delta
    // and flushes them into the done-chunk's toolCalls.
    if (options?.tools?.length) {
      body.tools = options.tools.map(t => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }))
    }

    applyCacheControl(body)

    // Zeitbombe 4 — the idle watchdog needs a controller to abort, and a
    // provider only ever receives a signal. This chains one onto the caller's:
    // Stop still propagates inward, and a stream that goes silent can cancel
    // its own request instead of leaving reader.read() pending forever.
    const guard = idleAbortGuard(options?.signal)
    let res: Response
    try {
      res = await this.send(body, guard.signal, true)

      // Retry without extended thinking if the model rejects it (e.g. older
      // Claude versions don't support `thinking`). With applyThinking building
      // an API-conform body this is a genuine fallback again rather than the
      // request that always ran.
      if (!res.ok && res.status === 400 && 'thinking' in body && mayDropAField(await res.clone().text())) {
        delete body.thinking
        res = await this.send(body, guard.signal, true)
      }

      if (!res.ok) throw await this.parseError(res)
    } catch (err) {
      // Nothing to watch — drop the listener on the caller's signal here, the
      // stream loop's `finally` below is never reached on this path.
      guard.release()
      throw err
    }

    // Track tool use blocks being built
    const toolUseBlocks: Map<number, { id: string; name: string; input: string }> = new Map()
    // Real token usage: message_start carries input_tokens, message_delta the
    // cumulative output_tokens. Surfaced on the done chunk exactly like the
    // OpenAI provider so the TokenCounter gets a real anchor on every backend.
    let inputTokens = 0
    let outputTokens = 0

    try {
      // Boundary: the SSE payloads are foreign, so each event is walked with
      // checked reads instead of being asserted into a declared shape.
      for await (const { data: raw } of parseSSEWithEvents<unknown>(res, { onIdle: guard.abort })) {
        if (options?.signal?.aborted) break
        const data = parseAnthropicStreamEvent(raw)

        switch (data.type) {
          case 'error': {
            // Anthropic reports a failure that happened AFTER the response
            // headers went out as an `error` EVENT on a healthy HTTP 200 —
            // overloaded_error when the fleet is saturated, api_error for an
            // internal fault. The switch had no arm for it, so the event was
            // dropped, the stream then ended without message_stop, and the user
            // got an empty 'disconnect' bubble that blamed their network for
            // the provider's outage. Surface the real thing, with the status
            // the retry policy in lib/http-status expects for it.
            const kind = data.error?.type
            const code = kind === 'overloaded_error' ? 'overloaded'
              : kind === 'rate_limit_error' ? 'rate_limit'
              : kind === 'authentication_error' ? 'auth'
              : 'network'
            const status = kind === 'overloaded_error' ? 529
              : kind === 'rate_limit_error' ? 429
              : kind === 'authentication_error' ? 401
              : 500
            throw new ProviderError(
              data.error?.message || `Anthropic stream error${kind ? ` (${kind})` : ''}`,
              'anthropic',
              code,
              status,
            )
          }

          case 'message_start': {
            const u = data.message?.usage
            if (u?.input_tokens) inputTokens = u.input_tokens
            break
          }

          case 'content_block_start': {
            // `index` keys the accumulator that content_block_delta later
            // appends to. It used to be read through a non-null assertion, so
            // an event without one opened a block under the key `undefined`,
            // and a delta that DID carry an index found nothing there — the
            // tool call went out with `{}` arguments.
            //
            // Proxies that omit the field are the reason this provider needs a
            // rule rather than an assertion (see messagesUrl). Skipping the
            // block was not that rule: it fixed the mixed stream and broke the
            // consistent one, where start and deltas BOTH leave the index out
            // and the old code — accidentally, both sides keyed on `undefined`
            // — got the call through intact. `keyForUnindexedBlock` is the
            // rule, and it is the same one the OpenAI accumulator uses.
            if (data.content_block?.type === 'tool_use') {
              const key = data.index ?? keyForUnindexedBlock(toolUseBlocks, data.content_block.id)
              toolUseBlocks.set(key, {
                id: data.content_block.id || '',
                name: data.content_block.name || '',
                input: '',
              })
              if (data.content_block.name) yield { content: '', toolProgress: { name: data.content_block.name, argsChars: 0 }, done: false }
            }
            break
          }

          case 'content_block_delta': {
            const delta = data.delta
            const dtype = delta?.type
            if (dtype === 'text_delta' && delta?.text) {
              yield { content: delta.text, done: false }
            } else if (dtype === 'thinking_delta' && delta?.thinking) {
              // Claude Extended Thinking stream — route to `thinking` so the
              // ThinkingBlock UI picks it up (same field as Ollama's native).
              yield { content: '', thinking: delta.thinking, done: false }
            } else if (dtype === 'input_json_delta' && delta?.partial_json) {
              // Ohne `index` ist es das Fragment des Blocks, der gerade
              // gefuellt wird — dieselbe Regel wie oben, dieselbe Funktion.
              const key = data.index ?? keyForUnindexedBlock(toolUseBlocks)
              const block = toolUseBlocks.get(key)
              if (block) {
                block.input += delta.partial_json
                if (block.name) yield { content: '', toolProgress: { name: block.name, argsChars: block.input.length }, done: false }
              }
            }
            break
          }

          case 'message_delta': {
            // End of message — flush tool calls. Map Anthropic's stop_reason
            // onto the unified finishReason ('max_tokens' → 'length', the key
            // the chat layer uses to explain thought-only/truncated turns).
            const stopReason = data.delta?.stop_reason
            if (data.usage?.output_tokens) outputTokens = data.usage.output_tokens
            const toolCalls = this.flushToolUseBlocks(toolUseBlocks)
            yield {
              content: '',
              toolCalls: toolCalls.length ? toolCalls : undefined,
              done: true,
              finishReason: stopReason === 'max_tokens' ? 'length' : (stopReason || 'stop'),
              promptEvalCount: inputTokens || undefined,
              evalCount: outputTokens || undefined,
            }
            return
          }

          case 'message_stop': {
            const toolCalls2 = this.flushToolUseBlocks(toolUseBlocks)
            yield {
              content: '', toolCalls: toolCalls2.length ? toolCalls2 : undefined, done: true, finishReason: 'stop',
              promptEvalCount: inputTokens || undefined, evalCount: outputTokens || undefined,
            }
            return
          }
        }
      }
    } catch (err) {
      // The watchdog fired: the stream did not fail, it went quiet. Terminal
      // chunk, same as a clean cut, instead of a raw error.
      if (isStreamIdleTimeout(err)) {
        yield {
          content: '', done: true, finishReason: 'disconnect',
          promptEvalCount: inputTokens || undefined, evalCount: outputTokens || undefined,
        }
        return
      }
      throw err
    } finally {
      guard.release()
    }

    // Stream ended without an explicit message_delta/message_stop — the
    // connection was cut mid-generation (same semantics as the OpenAI
    // provider's missing-[DONE] path).
    const toolCalls = this.flushToolUseBlocks(toolUseBlocks)
    yield {
      content: '', toolCalls: toolCalls.length ? toolCalls : undefined, done: true, finishReason: 'disconnect',
      promptEvalCount: inputTokens || undefined, evalCount: outputTokens || undefined,
    }
  }

  async chatWithTools(
    model: string,
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: ChatOptions,
  ): Promise<{ content: string; toolCalls: ToolCall[]; promptEvalCount?: number; evalCount?: number }> {
    messages = await resolveMessageAttachments(messages)
    const { system, anthropicMessages } = this.convertMessages(messages)

    const body: MessagesBody = {
      model,
      messages: anthropicMessages,
      max_tokens: options?.maxTokens && options.maxTokens > 0 ? options.maxTokens : 4096,
    }

    if (system) body.system = system
    // The Messages API takes 0 to 1 and answers anything above with a 400 (A33).
    if (options?.temperature !== undefined) body.temperature = Math.min(1, options.temperature)
    if (options?.topP !== undefined) body.top_p = options.topP
    if (options?.topK !== undefined) body.top_k = options.topK
    // Same extended-thinking gate as chatStream.
    this.applyThinking(body, options)

    // Convert OpenAI tool format to Anthropic format
    if (tools.length > 0) {
      body.tools = tools.map(t => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }))
    }

    applyCacheControl(body)

    let res = await this.send(body, options?.signal, false)

    // Retry without extended thinking if the model rejects it.
    if (!res.ok && res.status === 400 && 'thinking' in body && mayDropAField(await res.clone().text())) {
      delete body.thinking
      res = await this.send(body, options?.signal, false)
    }

    if (!res.ok) {
      throw await this.parseError(res)
    }

    // Boundary: checked parse, not `as AnthropicResponse`. The old assertion
    // also declared `content` non-optional and then iterated it — a body
    // without one (an error shape from a proxy fronting this endpoint) threw
    // a bare TypeError instead of an empty turn.
    const data = parseAnthropicMessageResponse(await res.json())

    let content = ''
    const toolCalls: ToolCall[] = []

    for (const block of data.content) {
      if (block.type === 'text') {
        content += block.text || ''
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          function: {
            // `name!` used to assert a field the same interface declared
            // optional. A tool_use block without one now dispatches on '',
            // which fails as a lookup instead of as an undefined property.
            name: block.name ?? '',
            arguments: isRecord(block.input) ? block.input : {},
          },
        })
      }
    }

    // Real usage (audit B7): without it the TokenCounter stayed on the
    // char/4 estimate for every Anthropic agent turn.
    return {
      content,
      toolCalls,
      promptEvalCount: data.usage?.input_tokens || undefined,
      evalCount: data.usage?.output_tokens || undefined,
    }
  }

  async listModels(): Promise<ProviderModel[]> {
    // Anthropic has no public /models endpoint
    return [...CLAUDE_MODELS]
  }

  async checkConnection(): Promise<boolean> {
    if (!this.config.apiKey) return false

    try {
      // Send a minimal request to verify the API key
      const res = await this.send({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }, undefined, false)
      // 200 or 400 (bad request but auth worked) both mean the key is valid
      return res.status !== 401 && res.status !== 403
    } catch {
      return false
    }
  }

  async getContextLength(model: string): Promise<number> {
    const known = CLAUDE_MODELS.find(m => model.includes(m.id.split('-').slice(0, 2).join('-')))
    return known?.contextLength || 200000
  }

  // ── Message conversion ───────────────────────────────────────

  private convertMessages(messages: ChatMessage[]): {
    system: string
    anthropicMessages: AnthropicRequestMessage[]
  } {
    let system = ''
    const anthropicMessages: AnthropicRequestMessage[] = []

    // The API wants a user turn first; a character card chat opens on the
    // greeting (see userTurnFirst).
    for (const msg of userTurnFirst(messages)) {
      if (msg.role === 'system') {
        // Anthropic: system goes in a separate parameter
        system += (system ? '\n\n' : '') + msg.content
        continue
      }

      if (msg.role === 'tool') {
        // Anthropic tool results are user messages with tool_result content blocks
        anthropicMessages.push({
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: msg.tool_call_id || 'unknown',
            content: msg.content,
          }],
        })
        continue
      }

      if (msg.role === 'assistant' && msg.tool_calls?.length) {
        // Assistant with tool calls → include tool_use content blocks
        const content: AnthropicRequestBlock[] = []
        if (msg.content) content.push({ type: 'text', text: msg.content })
        for (const tc of msg.tool_calls) {
          content.push({
            type: 'tool_use',
            id: tc.id || `toolu_${Math.random().toString(36).slice(2, 11)}`,
            name: tc.function.name,
            input: tc.function.arguments,
          })
        }
        anthropicMessages.push({ role: 'assistant', content })
        continue
      }

      // Regular user/assistant message — with optional images
      if (msg.images?.length && msg.role === 'user') {
        const content: AnthropicRequestBlock[] = []
        for (const img of msg.images) {
          content.push({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.data },
          })
        }
        content.push({ type: 'text', text: msg.content })
        anthropicMessages.push({ role: 'user', content })
      } else {
        anthropicMessages.push({ role: msg.role, content: msg.content })
      }
    }

    // Anthropic requires messages to alternate user/assistant.
    // Merge consecutive same-role messages. Block-array contents merge too
    // (audit B7): the agent loop pushes one tool-result message PER call, and
    // Anthropic requires all tool_result blocks answering one assistant turn
    // to arrive in ONE user message. The old string-only merge left two
    // parallel tool calls as two consecutive user messages, which the API
    // rejects — so any multi-tool batch broke the whole Anthropic agent path.
    const asBlocks = asContentBlocks
    const merged: AnthropicRequestMessage[] = []
    for (const msg of anthropicMessages) {
      const last = merged[merged.length - 1]
      if (!last || last.role !== msg.role) {
        merged.push(msg)
        continue
      }
      if (typeof last.content === 'string' && typeof msg.content === 'string') {
        last.content += '\n\n' + msg.content
      } else {
        last.content = [...asBlocks(last.content), ...asBlocks(msg.content)]
      }
    }

    return { system, anthropicMessages: merged }
  }

  // ── Tool call helpers ────────────────────────────────────────

  private flushToolUseBlocks(blocks: Map<number, { id: string; name: string; input: string }>): ToolCall[] {
    if (blocks.size === 0) return []

    const calls: ToolCall[] = []
    for (const [, block] of blocks) {
      // `input` is JSON text assembled from input_json_delta fragments. It can
      // decode to a non-object (a truncated stream, or a model that emitted
      // `null`) — the old annotation promised a Record and would have handed
      // `null` straight to the tool dispatcher. `isRecord` and not a bare
      // `typeof … === 'object'`: that one is true for an array too, so `[1,2]`
      // would still have arrived as "the arguments".
      let args: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(block.input)
        if (isRecord(parsed)) args = parsed
      } catch { /* empty */ }

      calls.push({
        id: block.id,
        function: { name: block.name, arguments: args },
      })
    }
    blocks.clear()
    return calls
  }

  // ── Error parsing ────────────────────────────────────────────

  private async parseError(res: Response): Promise<ProviderError> {
    const err = await this.readError(res)
    return res.status === 400 ? markAsked(err) : err
  }

  private async readError(res: Response): Promise<ProviderError> {
    let message = 'Anthropic: Request failed'
    let code: string = 'network'
    let serverMessage: string | undefined

    try {
      const data: unknown = await res.json()
      // Two shapes, and only the first one is Anthropic's. `{"error": {"message":
      // "..."}}` comes from the API; `{"error": "<string>"}` comes from our own
      // Rust proxy, which is what this provider talks through for every custom
      // baseUrl. Reading only the nested one dropped the proxy's reason on the
      // floor and left the bare default line above, so a relay that was simply
      // not running said nothing but "Request failed" (counter-check
      // 2026-09-04).
      const err = prop(data, 'error')
      serverMessage = asString(prop(err, 'message')) ?? asString(err)
      if (serverMessage) message = serverMessage
    } catch { /* use default */ }

    if (res.status === 401 || res.status === 403) {
      code = 'auth'
      message = 'Invalid Anthropic API key. Check Settings > Providers.'
    } else if (res.status === 429) {
      code = 'rate_limit'
      message = requestLimitMessage({ said: serverMessage, retryAfterMs: parseRetryAfter(res) })
    } else if (res.status === 404) {
      code = 'not_found'
    } else if (res.status === 529) {
      code = 'overloaded'
      message = 'Anthropic API is overloaded. Try again in a few seconds.'
    }

    // The endpoint was never reached. The proxy hands that back as
    // Response(503, {"error": "proxy_localhost_stream_chunked: error sending
    // request for url (...)"}), and a Rust command name has no business in a
    // chat bubble. Gated on the very getter that chose the proxy, and last in
    // the chain so a server that answered in real words keeps them.
    if (this.useLocalProxy && isLocalTransportFailure(message, this.baseUrl)) {
      message = this.isLanBackend
        ? localBackendUnreachableMessage(this.config.name, this.baseUrl)
        : remoteBackendUnreachableMessage(this.config.name, this.baseUrl)
      code = 'network'
    }

    // The throttle's own number, so the agent's retry ladder waits out the real
    // window instead of its 1.5 s guess (lib/http-status retryDelayMs).
    return new ProviderError(message, 'anthropic', code, res.status, undefined, parseRetryAfter(res))
  }
}
