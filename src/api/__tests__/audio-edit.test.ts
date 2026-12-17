// GitHub #308: the chat model's choice of the parts of a recording, the list
// the user checks, and the stretches that are written. The model is a fake
// that answers like a small local model does.
//
// Run: node_modules/.bin/vitest run src/api/__tests__/audio-edit.test.ts
import { describe, expect, it, vi } from 'vitest'

const llm = vi.hoisted(() => ({ prompts: [] as string[], answers: [] as string[] }))
vi.mock('../providers', () => ({
  getProviderForModel: () => ({
    modelId: 'qwen3:8b',
    provider: {
      async *chatStream(_model: string, messages: Array<{ content: string }>) {
        llm.prompts.push(messages[0].content)
        yield { content: llm.answers.shift() ?? 'none', done: false }
        yield { content: '', done: true }
      },
    },
  }),
}))
vi.mock('../agents/model-locality', () => ({ isLocalModelByName: (name: string) => name.startsWith('ollama::') }))

import {
  chooseParts, clock, keepSpans, keptLength, modelRefusal, parseKeep, selectionPrompt, toSections, transcriptWindows, wantsDenoise,
} from '../audio-edit'
import type { AudioSegment } from '../audio-edit'

const interview: AudioSegment[] = [
  { start: 1.1, end: 5.1, text: 'Wie lange kochen Sie schon in diesem Restaurant?' },
  { start: 5.1, end: 10.1, text: 'Seit 20 Jahren, ich habe hier als Lehrling angefangen.' },
  { start: 10.1, end: 16.1, text: 'Moment, ich muss kurz telefonieren, das Wetter ist heute schlecht.' },
  { start: 16.1, end: 19.1, text: 'Was ist Ihr Lieblingsgericht?' },
  { start: 19.1, end: 24.1, text: 'Ganz klar, das Risotto mit Steinpilzen.' },
]

describe('what the model is asked and how its answer is read', () => {
  it('numbers every line for the whole recording, with its time and the wish', () => {
    const prompt = selectionPrompt('nur meine Fragen und die Antworten des Kochs', interview, [3, 4], 2, 2)
    expect(prompt).toContain('part 2 of 2')
    expect(prompt).toContain('nur meine Fragen und die Antworten des Kochs')
    expect(prompt).toContain('[4] 0:16 Was ist Ihr Lieblingsgericht?')
    expect(prompt).toContain('[5] 0:19 Ganz klar')
  })

  it('reads lists, ranges, none and all, and only lines of its own part', () => {
    const ids = [0, 1, 2, 3, 4]
    expect([...parseKeep('1-2, 4-5', ids)].sort()).toEqual([0, 1, 3, 4])
    expect([...parseKeep('Keep: [1], [2] and 4 to 5.', ids)].sort()).toEqual([0, 1, 3, 4])
    expect(parseKeep('none', ids).size).toBe(0)
    expect(parseKeep('All of them.', ids).size).toBe(5)
    // A line of another part and a time copied from the lines are no choice.
    expect([...parseKeep('2, 9, 0:16', [1, 2])]).toEqual([1])
    expect(parseKeep('1-2000', ids).size).toBe(0)
  })

  it('a long transcript goes in parts that fit a small context window', () => {
    const long = Array.from({ length: 900 }, (_, i) => ({ start: i * 8, end: i * 8 + 7, text: 'a sentence of an interview that goes on for a while' }))
    const windows = transcriptWindows(long)
    expect(windows.length).toBeGreaterThan(1)
    expect(windows.flat()).toEqual(long.map((_, i) => i))
    for (const w of windows) expect(selectionPrompt('x', long, w, 1, windows.length).length).toBeLessThan(12_000)
  })
})

describe('the choice over a whole recording', () => {
  it('keeps the questions and answers the model named, part by part', async () => {
    llm.prompts = []
    llm.answers = ['1-2, 4-5']
    const progress: number[] = []
    const kept = await chooseParts('ollama::qwen3:8b', 'nur meine Fragen und die Antworten des Kochs', interview, (p) => progress.push(p.done))
    expect([...kept].sort()).toEqual([0, 1, 3, 4])
    expect(progress).toEqual([0, 1])
    expect(llm.prompts).toHaveLength(1)
  })

  it('a transcript never goes to a cloud model through this', async () => {
    expect(modelRefusal('anthropic::claude')).toMatch(/runs on this computer/)
    expect(modelRefusal(null)).toMatch(/Pick a chat model/)
    expect(modelRefusal('ollama::qwen3:8b')).toBeNull()
    llm.prompts = []
    await expect(chooseParts('anthropic::claude', 'x', interview, () => {})).rejects.toThrow(/this computer/)
    expect(llm.prompts).toHaveLength(0)
  })
})

describe('the list the user checks and what is written', () => {
  it('neighbouring lines with the same choice are one part', () => {
    const sections = toSections(interview, new Set([0, 1, 3, 4]))
    expect(sections.map((s) => [s.from, s.to, s.keep])).toEqual([[0, 1, true], [2, 2, false], [3, 4, true]])
    expect(sections[0].text).toBe(`${interview[0].text} ${interview[1].text}`)
  })

  it('kept parts get a little air, overlaps join, nothing runs past the end', () => {
    const sections = toSections(interview, new Set([0, 1, 3, 4]))
    expect(keepSpans(sections, 23.93)).toEqual([[0.85, 10.35], [15.85, 23.93]])
    expect(keptLength(keepSpans(sections, 23.93))).toBeCloseTo(17.58, 2)
    expect(keepSpans(sections.map((s) => ({ ...s, keep: false })))).toEqual([])
  })

  it('the noise switch starts on when the wish names the noise', () => {
    expect(wantsDenoise('Hintergrundrauschen raus, nur die Stellen mit meinen Fragen')).toBe(true)
    expect(wantsDenoise('remove the background noise')).toBe(true)
    expect(wantsDenoise('only the answers')).toBe(false)
  })

  it('times read like a player shows them', () => {
    expect(clock(5)).toBe('0:05')
    expect(clock(754)).toBe('12:34')
    expect(clock(7322)).toBe('2:02:02')
  })
})
