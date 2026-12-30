/**
 * GH #270: the web page of the computer on a phone. A sleeping chat engine
 * reads as loading, the message goes out by itself, a failed start says why.
 * Runs the shipped `postChat` of mobile-client/client.js.
 */
import { describe, expect, it } from 'vitest'
import { declarationSource } from './mobile-client-shell'

const loading = (phase: string) => new Response(JSON.stringify({ error: 'engine_loading', phase }), { status: 503 })

function page(answers: Array<() => Response>) {
  const msgs = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }]
  const shown: string[] = []
  const signals: Array<AbortSignal | undefined> = []
  const fetch = async (_url: string, init: { signal?: AbortSignal }) => {
    if (init.signal?.aborted) throw new DOMException('stopped', 'AbortError')
    signals.push(init.signal)
    return answers.shift()!()
  }
  const postChat = new Function('fetch', 'msgs', 'renderChat', 'absorbRefresh', 'TOKEN', 'ENGINE_POLL_MS', `${declarationSource('postChat')}\nreturn postChat`)(
    fetch, msgs, () => shown.push(msgs[1].content), (r: Response) => r, 't', 1,
  ) as (body: unknown, signal?: AbortSignal) => Promise<Response>
  return { postChat, shown, msgs, sent: () => signals.length }
}

describe('the web page of the computer wakes its chat engine', () => {
  it('says what the computer does, asks again and hands on the answer', async () => {
    const p = page([() => loading('rendering'), () => loading('loading'), () => loading('loading'), () => new Response('ok')])
    expect(await (await p.postChat({})).text()).toBe('ok')
    expect(p.shown).toEqual([
      'Your computer finishes a picture or video first, then it loads its chat model…',
      'Your computer is loading its chat model…',
      '',
    ])
  })

  it('a failed start rejects with the reason of the computer', async () => {
    const p = page([() => loading('loading'), () => new Response('{"error":"engine_failed","message":"out of memory"}', { status: 503 })])
    await expect(p.postChat({})).rejects.toMatchObject({ name: 'EngineFailed', message: 'out of memory' })
    expect(p.msgs[1].content).toBe('')
  })

  it('Stop ends the wait, and any other answer passes through', async () => {
    const stop = new AbortController()
    const p = page([() => { stop.abort(); return loading('loading') }])
    await expect(p.postChat({}, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(p.sent()).toBe(1)
    expect((await page([() => new Response('busy', { status: 503 })]).postChat({})).status).toBe(503)
  })
})
