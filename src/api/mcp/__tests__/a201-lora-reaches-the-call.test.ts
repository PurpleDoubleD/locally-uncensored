/**
 * A201 (Discord, 30.12.2026): image_generate with a LoRA arrived broken from
 * Qwen models. The built-in engine makes a grammar of the schema in which the
 * optional keys of a nested object come only in the order listed. After
 * `lora` the key `steps` was forbidden while any unknown key was allowed, so
 * the raw call read {"lora": "…", "loraStrength": 0.8, "steps}: 30}[": 30}.
 */
import { describe, it, expect } from 'vitest'
import { toolRegistry } from '../index'
import type { JSONSchemaProp } from '../types'
import { checkedMediaSettings, loraToolArgs, modelIsTheLora } from '../../../lib/media-tool-args'
import { validateToolArgs } from '../../agents/args-validator'

/** Paths of objects below the top level that name optional keys and also take unknown ones. */
function orderTraps(prop: JSONSchemaProp, path: string): string[] {
  const own = prop.properties ?? {}
  const optional = Object.keys(own).filter((k) => !(prop.required ?? []).includes(k))
  const here = optional.length > 0 && prop.additionalProperties ? [path] : []
  return [
    ...here,
    ...Object.entries(own).flatMap(([k, p]) => orderTraps(p, `${path}.${k}`)),
    ...(prop.items ? orderTraps(prop.items, `${path}[]`) : []),
  ]
}

const props = (name: string) => toolRegistry.getAll().find((t) => t.name === name)!.inputSchema.properties

describe('A201: the schema leaves the model room for the right keys', () => {
  it('no built-in tool nests optional keys next to free ones', () => {
    const traps = toolRegistry.getAll().filter((t) => t.source === 'builtin')
      .flatMap((t) => Object.entries(t.inputSchema.properties).flatMap(([k, p]) => orderTraps(p, `${t.name}.${k}`)))
    expect(traps).toEqual([])
  })

  it('LoRA, strength and steps are arguments of their own', () => {
    expect(Object.keys(props('image_generate'))).toEqual(expect.arrayContaining(['lora', 'loraStrength', 'steps', 'settings']))
  })

  it('the LoRA is asked for before the model', () => {
    const order = Object.keys(props('image_generate'))
    expect(order.indexOf('lora')).toBeLessThan(order.indexOf('model'))
  })

  it('the model text names the choice in Create, not the first installed model', () => {
    for (const tool of ['image_generate', 'video_generate']) {
      expect(props(tool).model.description).toContain('chosen in Create')
      expect(props(tool).model.description).not.toContain('first installed')
    }
  })
})

describe('A201: what the call carries is read as it was meant', () => {
  it('the flat call passes the argument check unchanged', () => {
    const args = { prompt: 'a lighthouse', lora: ['a', 'b'], loraStrength: [0.7, 0.4], steps: 30 }
    const checked = validateToolArgs(args, toolRegistry.getAll().find((t) => t.name === 'image_generate')!.inputSchema)
    expect(checked).toMatchObject({ valid: true, coerced: args })
  })

  it('keys in `settings` still work, a number sent as text included', () => {
    expect(checkedMediaSettings({ lora: 'a', loraStrength: 0.8, steps: '30' })).toEqual({ lora: 'a', loraStrength: 0.8, steps: 30 })
    expect(checkedMediaSettings(undefined)).toEqual({})
  })

  it('a setting of the wrong type is refused with its key', () => {
    expect(checkedMediaSettings({ steps: 'many' })).toMatch(/^Error: settings: steps: expected number/)
  })

  it('a list written as text becomes the list', () => {
    expect(loraToolArgs({ lora: '["a.safetensors", "b.safetensors"]', loraStrength: [0.7, 0.4] }))
      .toEqual({ lora: ['a.safetensors', 'b.safetensors'] })
  })

  it('a list of one strength counts for every LoRA', () => {
    expect(loraToolArgs({ lora: ['a', 'b'], loraStrength: [0.5] })).toEqual({ loraStrength: 0.5 })
  })

  it('a model that only repeats the LoRA is no model', () => {
    expect(modelIsTheLora({ model: 'ink_v2.safetensors', lora: ['ink_v2'] })).toBe(true)
    expect(modelIsTheLora({ model: 'z-image-turbo.safetensors', lora: ['ink_v2'] })).toBe(false)
    expect(modelIsTheLora({ model: 'ink_v2.safetensors' })).toBe(false)
  })

  it('leaves everything else as it came', () => {
    expect(loraToolArgs({ lora: 'a.safetensors, b.safetensors', loraStrength: 0.8 })).toEqual({})
    expect(loraToolArgs({ lora: '[draft] ink.safetensors' })).toEqual({})
    expect(loraToolArgs({ prompt: 'x' })).toEqual({})
  })
})
