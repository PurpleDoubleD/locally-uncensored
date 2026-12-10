import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCompactSummary } from '../../lib/compact-run'
import { useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { localFetchStream } from '../backend'

vi.mock('../backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../backend')>(),
  localFetchStream: vi.fn(),
}))

const MODEL = 'openai::test-model'
const TURNS = [{ role: 'user', content: 'Investigate a slow request. '.repeat(100) }]
const SUMMARY = 'TASK\nInvestigate a slow request.\n\nFACTS\nThe request is still making progress.'

function streamSummary(finishAfterMs: number, intervalMs = 10_000) {
  const aborted = vi.fn()
  vi.mocked(localFetchStream).mockImplementationOnce(async (_url, options) => {
    const encoder = new TextEncoder()
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (content: string) => controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
        ))
        send(' ')
        const progress = setInterval(() => send(' '), intervalMs)
        const finish = setTimeout(() => {
          clearInterval(progress)
          send(SUMMARY)
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        }, finishAfterMs)
        options?.signal?.addEventListener('abort', () => {
          aborted(Date.now())
          clearInterval(progress)
          clearTimeout(finish)
          controller.error(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
  })
  return aborted
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 })
  useProviderStore.getState().setProviderConfig('openai', {
    baseUrl: 'http://127.0.0.1:8080/v1',
    isLocal: true,
    managed: false,
  })
  useSettingsStore.getState().updateSettings({ chatFirstReplyTimeoutSeconds: 0 })
})

afterEach(() => {
  vi.useRealTimers()
  vi.mocked(localFetchStream).mockReset()
})

describe('the compaction deadline on a local OpenAI-compatible backend', () => {
  it.each([
    { setting: 1_800, finishAfterMs: 1_500_000 },
    { setting: 0, finishAfterMs: 1_900_000 },
  ])('keeps a healthy stream alive with Chat Reply Timeout set to $setting', async ({ setting, finishAfterMs }) => {
    useSettingsStore.getState().updateSettings({ chatFirstReplyTimeoutSeconds: setting })
    const aborted = streamSummary(finishAfterMs)
    const result = runCompactSummary({ turns: TURNS, activeModel: MODEL })
    await vi.advanceTimersByTimeAsync(finishAfterMs + 10_000)
    expect(aborted).not.toHaveBeenCalled()
    expect(await result).toMatchObject({
      ok: true,
      summary: { facts: expect.stringContaining('still making progress') },
    })
  })

  it('bounds a continuously streaming local call when a finite limit is set', async () => {
    useSettingsStore.getState().updateSettings({ chatFirstReplyTimeoutSeconds: 180 })
    const aborted = streamSummary(200_000)
    const result = runCompactSummary({ turns: TURNS, activeModel: MODEL })
    await vi.advanceTimersByTimeAsync(180_000)
    expect(aborted).toHaveBeenCalledWith(180_000)
    expect(await result).toMatchObject({ ok: false, reason: 'call-failed' })
  })

  it('still aborts a stream that goes silent after its first chunk', async () => {
    const aborted = streamSummary(150_000, 90_000)
    const result = runCompactSummary({ turns: TURNS, activeModel: MODEL })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await result).toMatchObject({ ok: false })
    expect(aborted).toHaveBeenCalledWith(60_000)
  })

  it('still sends Stop to a healthy stream after the old deadline', async () => {
    const aborted = streamSummary(150_000)
    const stop = new AbortController()
    const result = runCompactSummary({ turns: TURNS, activeModel: MODEL, signal: stop.signal })
    await vi.advanceTimersByTimeAsync(130_000)
    stop.abort()
    expect(await result).toMatchObject({ ok: false, reason: 'aborted' })
    expect(aborted).toHaveBeenCalledWith(130_000)
  })

  it('keeps the existing cloud deadline when the local setting is Off', async () => {
    useProviderStore.getState().setProviderConfig('openai', {
      baseUrl: 'https://api.example.test/v1',
      isLocal: false,
    })
    const aborted = streamSummary(150_000)
    const result = runCompactSummary({ turns: TURNS, activeModel: MODEL })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(aborted).toHaveBeenCalledWith(120_000)
    expect(await result).toMatchObject({ ok: false, reason: 'call-failed' })
  })
})
