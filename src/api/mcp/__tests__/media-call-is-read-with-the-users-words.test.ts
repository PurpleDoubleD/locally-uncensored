/**
 * A201: a call that lost something on the way is put right against what the
 * user wrote, and the prompt check still reads it as the model sent it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const io = vi.hoisted(() => ({ checked: [] as string[], rendered: [] as Array<Record<string, unknown>>, block: '', characters: [] as unknown[] }))
vi.mock('../../../lib/render/safety', async (orig) => ({
  ...(await orig<typeof import('../../../lib/render/safety')>()),
  checkPromptSafety: (text: string) => { io.checked.push(text); return { blocked: !!io.block && text.includes(io.block), reason: 'policy' } },
}))
vi.mock('../../../lib/characters', async (orig) => ({ ...(await orig<typeof import('../../../lib/characters')>()), listLocalCharacters: async () => io.characters }))
vi.mock('../../mlx-image', async (orig) => ({ ...(await orig<typeof import('../../mlx-image')>()), isMlxImageHost: () => false }))
vi.mock('../../vram-handoff', async (orig) => ({
  ...(await orig<typeof import('../../vram-handoff')>()),
  vramHandoffGenerate: async (_k: string, args: Record<string, unknown>) => { io.rendered.push(args); return 'Image generated: a.png (prompt: "x")\nhttp://localhost:8188/view?filename=a.png' },
}))

import { toolRegistry } from '../index'
import { executeParallel, APPROVE_ALL } from '../../agents/tool-executor'
import type { AgentRunContext } from '../../agent-context'

const text = 'A village with the LoRA "ink.safetensors" at strength 0.8 and 30 steps.'
const run = { token: 't', chatId: null, conversationId: 'c1', workspace: null, artifactMode: false, readOnlyShellTurn: false, mode: null, mediaAsk: { text, all: text, single: true } } as unknown as AgentRunContext
const call = async (args: Record<string, unknown>) => (await executeParallel([{ id: 'a', toolName: 'image_generate', args, run }], {
  getTool: (n) => toolRegistry.getToolByName(n), execute: (n, a, r) => toolRegistry.execute(n, a, 1, r), awaitApproval: APPROVE_ALL,
}))[0]

beforeEach(() => { io.checked.length = 0; io.rendered.length = 0; io.block = ''; io.characters = [] })

describe('image_generate reads the call with the words of the user', () => {
  it('a list of numbers as the LoRA is not sent back, the render gets what was asked', async () => {
    const res = await call({ prompt: 'a village', lora: [0.8, 30], model: 'ink.safetensors', denoise: 'light' })
    expect(res.status).toBe('completed')
    expect(io.rendered[0]).toMatchObject({ prompt: 'a village', lora: ['ink.safetensors'], loraStrength: 0.8, steps: 30 })
    expect(io.rendered[0].model).toBeUndefined()
  })

  it('NEGATIVE CONTROL: a call without a prompt is still sent back', async () => {
    const res = await call({ lora: 'ink' })
    expect(res.status).toBe('failed')
    expect(res.error).toMatch(/prompt/)
    expect(io.rendered).toEqual([])
  })

  it('the subject as a character: made from the words where none is trained, else the list comes back', async () => {
    const sailor = { ...run, mediaAsk: { text: 'an old sailor', all: 'an old sailor', single: true } } as unknown as AgentRunContext
    const out = await toolRegistry.execute('image_generate', { prompt: 'a sailor', character: 'sailor' }, 1, sailor)
    expect(out).toMatch(/^Image generated: [\s\S]*No character is trained on this computer, so "sailor" was made from the prompt alone\.\nhttp/)
    io.characters = [{ id: 'l', name: 'luna', source: 'local', triggerWord: 'luna', file: 'char_luna_zimage.safetensors' }]
    expect(await toolRegistry.execute('image_generate', { prompt: 'a sailor', character: 'sailor' }, 1, sailor)).toMatch(/^Error: .*luna/)
  })

  it('the prompt check reads the words that are left out below, and can still stop the call', async () => {
    const raw = { prompt: 'a village', model: 'made up words', character: 'nobody named', settings: { sampler: 'odd', style: 'stopword' } }
    await call(raw)
    for (const word of ['made up words', 'nobody named', 'odd', 'stopword']) expect(io.checked[0]).toContain(word)
    io.rendered.length = 0
    io.block = 'stopword'
    expect((await call(raw)).result ?? (await call(raw)).error).toMatch(/^Error: /)
    expect(io.rendered).toEqual([])
  })
})
