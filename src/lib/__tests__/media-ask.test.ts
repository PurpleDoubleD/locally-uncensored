/**
 * A201 (Discord, 30.12.2026): a small model knows what was asked and sends it
 * wrong. The calls below are raw ones of Qwen3-0.6B and Qwen3-4B on the built
 * in engine; what must come out is what the user wrote.
 */
import { describe, it, expect } from 'vitest'
import { groundMediaArgs, lorasNamedIn, mediaAskOf, namedIn, type MediaAsk } from '../media-ask'

const ONE = 'Make an image of a red lighthouse at sunset with the LoRA "watercolor_v2.safetensors" at strength 0.8.'
const TWO = 'Make an image of a boat. Use the LoRAs "watercolor_v2.safetensors" at strength 0.7 and "fine_detail_xl.safetensors" at strength 0.4.'
const ask = (text: string, more: Partial<MediaAsk> = {}): MediaAsk => ({ text, all: text, single: true, ...more })
const run = (raw: Record<string, unknown>, a?: MediaAsk) => groundMediaArgs(raw, a).args

describe('what the user names', () => {
  it.each([
    ['"a.safetensors" at strength 0.8', 0.8], ['a.safetensors (0.65)', 0.65], ['a.safetensors:1.2', 1.2], ['a.safetensors mit Stärke 0,5', 0.5],
    ['a.safetensors strength: -2', -2], ['a.safetensors z siłą 0,7', 0.7], ['a.safetensors', undefined], ['a.safetensors and 30 steps', undefined],
  ])('LoRA and strength in %s', (text, strength) => {
    expect(lorasNamedIn(`A cat with ${text}`)).toEqual([{ name: 'a.safetensors', ...(strength === undefined ? {} : { strength }) }])
  })

  it('two LoRAs keep their own strengths, a folder stays in the name', () => {
    expect(lorasNamedIn(TWO)).toEqual([{ name: 'watercolor_v2.safetensors', strength: 0.7 }, { name: 'fine_detail_xl.safetensors', strength: 0.4 }])
    expect(lorasNamedIn('with sdxl/ink.safetensors')).toEqual([{ name: 'sdxl/ink.safetensors' }])
  })

  it('a LoRA the user does not want is not named', () => {
    for (const no of ['without', "don't use", 'ohne', 'nicht', 'bez']) expect(lorasNamedIn(`A cat ${no} a.safetensors`)).toEqual([])
  })

  it('numbers with their unit, and nothing where two disagree', () => {
    expect(namedIn('832x1216, 24 steps, CFG 5, seed 77')).toMatchObject({ steps: 24, cfg: 5, seed: 77, size: { width: 832, height: 1216 } })
    expect(namedIn('30 Schritte in 16:9')).toMatchObject({ steps: 30, aspectRatio: '16:9' })
    expect(namedIn('30 kroków')).toMatchObject({ steps: 30 })
    expect(namedIn('once with 20 steps and once with 40 steps').steps).toBeNull()
    expect(namedIn('3 cats at 12:30, 2 x 4 windows, a 1080p look')).toMatchObject({ steps: null, size: null, aspectRatio: null, loras: [] })
  })
})

describe('raw calls of small models', () => {
  const want = { lora: ['watercolor_v2.safetensors'], loraStrength: [0.8] }
  it.each([
    ['the LoRA as the model, its strength in settings', { model: 'watercolor_v2.safetensors', settings: { strength: 0.8 } }],
    ['the LoRA one level down, a denoise from nowhere', { model: 'watercolor_v2.safetensors', settings: { lora: ['watercolor_v2.safetensors'], strength: 0.8 } }],
    ['a list of numbers as the LoRA', { model: 'watercolor_v2.safetensors', settings: { lora: [0.8], loraStrength: [0.8], steps: 5 } }],
    ['steps, CFG, seed and scheduler nobody named', { lora: ['watercolor_v2.safetensors'], steps: 5, model: 'none', character: 'none', settings: { cfg: 0, scheduler: 'stability-9.6', seed: 123 } }],
    ['the LoRA only in the prompt', { prompt: 'a lighthouse, using watercolor_v2.safetensors at 0.8' }],
    ['Qwen3.5: the LoRA as the character, as the start picture, its strength as the character', { character: '0.8', inputImage: 'watercolor_v2.safetensors', denoise: 0.75 }],
    ['Qwen3.5: a part of the LoRA as the character', { model: 'watercolor_v2.safetensors', character: 'watercolor' }],
    ['Qwen3-0.6B: numbers borrowed from the file name and the strength, a size against its ratio', { steps: 2, model: 'lu_image_model', settings: { cfg: 0.8, width: 512, height: 512, aspectRatio: '16:9' } }],
    ['the key of the report', { lora: 'watercolor_v2.safetensors', settings: { loraStrength: 0.8, model: 'v1' } }],
  ])('%s', (_, raw) => {
    const { prompt: _p, ...args } = run({ prompt: 'a lighthouse', ...raw }, ask(ONE))
    expect(args).toEqual(want)
  })

  it('a garbled key is read as the one it means: the call of the report', () => {
    expect(run({ settings: { lora: 'watercolor_v2.safetensors', loraStrength: 0.8, 'steps}: 30}[': 30 } })).toEqual({ lora: 'watercolor_v2.safetensors', loraStrength: 0.8, steps: 30 })
  })

  it('the prompt is never touched', () => {
    expect(run({ prompt: 'none', model: 'none' }, ask(ONE)).prompt).toBe('none')
  })
})

describe('strengths written into the name', () => {
  const text = 'A sailor using soft_light.safetensors:0.3 and grain_35mm.safetensors:0.7'
  it('come apart, from the user\'s words and from the call', () => {
    const want = { lora: ['soft_light.safetensors', 'grain_35mm.safetensors'], loraStrength: [0.3, 0.7] }
    expect(run({ lora: ['soft_light.safetensors:0.3', 'grain_35mm.safetensors:0.7'] }, ask(text))).toEqual(want)
    expect(run({ model: 'soft_light.safetensors:0.3', inputImage: 'grain_35mm.safetensors:0.7' }, ask(text))).toEqual(want)
    expect(run({ lora: ['ink:0.4'] }, ask('a cat with ink'))).toEqual({ lora: ['ink'], loraStrength: [0.4] })
  })
  it('the files of the message are the list, however the call spells them', () => {
    for (const lora of [['weight 0.45', 'velvet_paint.safetensors'], ['LoRA velvet_paint', 'safetensors'], 'lora:velvet_paint.safetensors:0.55']) {
      expect(run({ lora }, ask('an owl, lora: velvet_paint.safetensors (0.55)'))).toEqual({ lora: ['velvet_paint.safetensors'], loraStrength: [0.55] })
    }
  })
  it('a number in the list is no LoRA, nor is a misspelt ending', () => {
    const one = ask('an owl, lora: velvet_paint.safetensors (0.55)')
    expect(run({ lora: ['velvet_paint.safetensors', '0.55'], loraStrength: [0.55] }, one)).toEqual({ lora: ['velvet_paint.safetensors'], loraStrength: [0.55] })
    expect(run({ lora: ['safe_tensors'], inputImage: 'attachment N' }, one)).toEqual({ lora: ['velvet_paint.safetensors'], loraStrength: [0.55] })
  })
})

describe('"Try again." after a declined call', () => {
  const first = 'Make an image of a village with the LoRA "watercolor_v2.safetensors" at strength 0.8 and 30 steps.'
  const again: MediaAsk = { text: 'Try again.', all: `${first}\nTry again.`, single: true }
  const want = { lora: ['watercolor_v2.safetensors'], loraStrength: [0.8] }

  it.each([
    ['in model', { model: 'watercolor_v2.safetensors' }],
    ['in character', { character: 'watercolor_v2.safetensors', loraStrength: 0.8 }],
    ['in settings, under a made-up key', { settings: { lora_file: 'watercolor_v2' } }],
  ])('the LoRA of the first message is not lost: %s', (_where, call) => {
    expect(groundMediaArgs({ prompt: 'x', ...call }, again).args).toEqual({ prompt: 'x', ...want })
  })

  it('a right call stays right, its steps too', () => {
    expect(groundMediaArgs({ prompt: 'x', lora: 'watercolor_v2.safetensors', loraStrength: 0.8, steps: 30 }, again).args).toEqual({ prompt: 'x', ...want, steps: 30 })
  })

  it.each([
    ['a seed', { settings: { seed: 42 } }],
    ['a ratio', { settings: { aspectRatio: '16:9' } }],
    ['a size', { settings: { width: 1024, height: 576 } }],
  ])('what Qwen3.8 27B changes on its own after two declines is not the user\'s: %s', (_what, extra) => {
    expect(groundMediaArgs({ prompt: 'x', lora: 'watercolor_v2.safetensors', loraStrength: 0.8, steps: 30, ...extra }, again).args).toEqual({ prompt: 'x', ...want, steps: 30 })
  })

  it.each([
    ['a tall poster of a fox', { aspectRatio: '9:16' }],
    ['ein Fuchs im Hochformat', { aspectRatio: '9:16' }],
    ['a banner for my shop', { width: 1536, height: 640 }],
    ['zdjęcie lisa w pionie', { aspectRatio: '9:16' }],
    ['縦長のキツネの絵', { aspectRatio: '9:16' }],
  ])('NEGATIVE CONTROL: a shape chosen from words stays: %s', (text, settings) => {
    expect(run({ prompt: 'x', settings }, ask(text))).toEqual({ prompt: 'x', ...settings })
  })

  it('NEGATIVE CONTROL: "the same seed" keeps the seed of the call', () => {
    expect(run({ prompt: 'x', settings: { seed: 42 } }, ask('the same seed, but at night')).seed).toBe(42)
  })

  it('NEGATIVE CONTROL: a call without any trace of it gets no LoRA', () => {
    expect(groundMediaArgs({ prompt: 'x' }, again).args).toEqual({ prompt: 'x' })
  })
})

describe('NEGATIVE CONTROLS: what the model may decide', () => {
  it('a shape from words, a step count for a wish about quality', () => {
    expect(run({ prompt: 'x', settings: { width: 1536, height: 640 } }, ask('a wide panorama'))).toMatchObject({ width: 1536, height: 640 })
    expect(run({ prompt: 'x', steps: 45 }, ask('more detail please'))).toMatchObject({ steps: 45 })
  })

  it('values from an earlier message of the chat', () => {
    const later = ask('again, but at night', { all: `${ONE} 30 steps\nagain, but at night` })
    expect(run({ prompt: 'x', lora: 'watercolor_v2', loraStrength: 0.8, steps: 30 }, later)).toEqual({ prompt: 'x', lora: ['watercolor_v2.safetensors'], loraStrength: [0.8], steps: 30 })
  })

  it('a model named by a part of its name stays, an invented one goes', () => {
    expect(run({ model: 'flux1-dev.safetensors' }, ask('use flux for a cat')).model).toBe('flux1-dev.safetensors')
    expect(run({ model: 'composite_v2' }, ask('a cat')).model).toBeUndefined()
  })

  it('a character the user names stays', () => {
    expect(run({ prompt: 'x', character: 'Luna' }, ask('Luna on a beach')).character).toBe('Luna')
  })

  it('a file the user calls the model is no LoRA', () => {
    expect(run({ model: 'pony_v6.safetensors' }, ask('a cat with the model pony_v6.safetensors'))).toEqual({ model: 'pony_v6.safetensors' })
  })

  it('a picture and a clip in one message: nothing is forced onto either', () => {
    expect(run({ prompt: 'x' }, ask(`${ONE} Then animate it.`, { single: false }))).toEqual({ prompt: 'x' })
  })

  it('without the words of a user a call keeps its values', () => {
    expect(run({ model: 'composite_v2', steps: 5, settings: { cfg: 3 } })).toEqual({ model: 'composite_v2', steps: 5, cfg: 3 })
  })
})

it('the words are what was typed: no file text, no hidden note, the persona too', () => {
  const all = mediaAskOf({
    systemPrompt: 'Always 40 steps.',
    messages: [
      { role: 'user', content: 'read this\n\n[file: 99 steps]', displayContent: 'read this' },
      { role: 'user', content: 'job done', hidden: true }, { role: 'assistant', content: 'ok 12 steps' },
    ],
  }, 'a cat', true).all
  expect(all).toBe('Always 40 steps.\nread this\na cat')
})
