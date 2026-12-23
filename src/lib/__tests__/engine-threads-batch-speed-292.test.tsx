/**
 * @vitest-environment jsdom
 *
 * GH #292: "adjustable tokens per second and threads and batch size". Threads
 * were a bare number field with -1 for auto, a batch size was not there at
 * all, and the chat showed no speed: the line under an answer said tokens in
 * and out, never how fast they came.
 *
 * Now: threads and batch size are two choices in Settings, LU Engine
 * (expert), both on Auto unless picked; the batch reaches llama-server as -b
 * and -ub (engine.rs, BATCH_SIZES); and the line under an answer adds the
 * speed the server measured (Ollama's eval_duration, llama-server's timings).
 *
 * Run: npx vitest run src/lib/__tests__/engine-threads-batch-speed-292.test.tsx
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ENGINE_BATCH_SIZES, engineBatchSize, engineThreadChoices } from '../engine-batch'
import { addCallUsage, requestUsageLine, writeSpeed } from '../request-usage'
import { parseOpenAIStreamChunk } from '../../api/providers/wire'
import { findEntry } from '../settings-catalog'
import { DEFAULT_SETTINGS } from '../constants'
import { useSettingsStore } from '../../stores/settingsStore'
import { BuiltinEngineSettings } from '../../components/settings/BuiltinEngineSettings'
import { OpenAIProvider } from '../../api/providers/openai-provider'

const root = resolve(__dirname, '../../..')

describe('threads and batch size', () => {
  beforeEach(() => useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } }))
  afterEach(() => cleanup())

  it('both start on Auto', () => {
    expect(DEFAULT_SETTINGS.builtinEngine.threads).toBe(-1)
    expect(engineBatchSize(DEFAULT_SETTINGS.builtinEngine.batchSize)).toBe(0)
    // An older profile without the field is auto too.
    expect(engineBatchSize(undefined)).toBe(0)
  })

  it('the offered sizes are the ones Rust passes, nothing else', () => {
    const rust = readFileSync(resolve(root, 'src-tauri/src/commands/engine.rs'), 'utf8')
    const list = /pub\(crate\) const BATCH_SIZES: &\[u32\] = &\[([^\]]+)\];/.exec(rust)?.[1]
    expect(list?.split(',').map((x) => Number(x.trim()))).toEqual([...ENGINE_BATCH_SIZES])
    expect(engineBatchSize(777)).toBe(0)
    // The tuning goes to Rust as it is stored, camelCase (serde rename_all).
    expect(rust).toMatch(/pub batch_size: u32,/)
  })

  it('threads offer Auto and one up to the processor threads, and keep a larger stored value', () => {
    expect(engineThreadChoices(4, -1)).toEqual([-1, 1, 2, 3, 4])
    expect(engineThreadChoices(4, 12)).toEqual([-1, 1, 2, 3, 4, 12])
  })

  it('Settings shows both as choices and stores what is picked', () => {
    render(<BuiltinEngineSettings />)
    const threads = screen.getByTestId('engine-threads') as HTMLSelectElement
    const batch = screen.getByTestId('engine-batch-size') as HTMLSelectElement
    expect(threads.selectedOptions[0].textContent).toBe('Auto')
    expect(batch.selectedOptions[0].textContent).toBe('Auto')
    fireEvent.change(batch, { target: { value: '1024' } })
    fireEvent.change(threads, { target: { value: '2' } })
    const tuning = useSettingsStore.getState().settings.builtinEngine
    expect(tuning.batchSize).toBe(1024)
    expect(tuning.threads).toBe(2)
    fireEvent.change(threads, { target: { value: '-1' } })
    expect(useSettingsStore.getState().settings.builtinEngine.threads).toBe(-1)
  })

  it('the chat can set the batch size too, only to an offered value', () => {
    const entry = findEntry('builtinEngine.batchSize')
    expect(entry).toBeTruthy()
    expect(entry!.parse('2048')).toEqual({ ok: true, value: 2048 })
    expect(entry!.parse('auto')).toEqual({ ok: true, value: 0 })
    expect(entry!.parse('777').ok).toBe(false)
  })
})

describe('tokens per second under the answer', () => {
  it('llama-server sends its own timing on the last chunk, and it is read', () => {
    const chunk = parseOpenAIStreamChunk({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      timings: { prompt_n: 120, prompt_ms: 300, predicted_n: 200, predicted_ms: 4000, predicted_per_second: 50 },
    })
    expect(chunk.timings).toEqual({ predicted_n: 200, predicted_ms: 4000 })
  })

  it('the LU Engine stream hands the timing on with its last chunk', async () => {
    const provider = new OpenAIProvider({ id: 'openai', name: 'LU Engine', enabled: true, baseUrl: 'https://engine.test/v1', apiKey: '', isLocal: false })
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}', '',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"predicted_n":200,"predicted_ms":4000}}', '',
      'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":200}}', '',
      'data: [DONE]', '',
    ].join('\n')
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(sse, { status: 200 }))
    const chunks = []
    for await (const c of provider.chatStream('m', [{ role: 'user', content: 'hi' }])) chunks.push(c)
    vi.restoreAllMocks()
    const done = chunks.find((c) => c.done)
    expect(done?.evalDurationMs).toBe(4000)
    expect(done?.evalCount).toBe(200)
  })

  it('the line says how fast the answer was written', () => {
    const u = addCallUsage(undefined, { promptEvalCount: 120, evalCount: 200, evalDurationMs: 4000 })
    expect(writeSpeed(u)).toBe(50)
    expect(requestUsageLine(u)?.text).toBe('120 in · 200 out · 50 tok/s')
    expect(requestUsageLine(u)?.title).toMatch(/50 tokens per second/)
  })

  it('an agent answer of several calls is one speed over all timed writing', () => {
    let u = addCallUsage(undefined, { promptEvalCount: 100, evalCount: 30, evalDurationMs: 1000 })
    u = addCallUsage(u, { promptEvalCount: 200, evalCount: 90, evalDurationMs: 2000 })
    expect(writeSpeed(u)).toBe(40)
  })

  it('no timing, no speed: the line stays as it was, nothing is estimated', () => {
    const u = addCallUsage(undefined, { promptEvalCount: 120, evalCount: 200 })
    expect(writeSpeed(u)).toBeNull()
    expect(requestUsageLine(u)?.text).toBe('120 in · 200 out')
  })

  it('a slow model shows one decimal', () => {
    const u = addCallUsage(undefined, { promptEvalCount: 10, evalCount: 21, evalDurationMs: 5000 })
    expect(requestUsageLine(u)?.text).toBe('10 in · 21 out · 4.2 tok/s')
  })

  it('the agent loop carries the timing of each call to the line', () => {
    const src = readFileSync(resolve(root, 'src/lib/provider-stream.ts'), 'utf8')
    expect(src).toMatch(/turn\.evalDurationMs = chunk\.evalDurationMs/)
  })
})
