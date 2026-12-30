/**
 * Thinking levels of Ollama models (lib/ollama-effort.ts).
 *
 * Ollama models had no level at all in LU, only Think on and off, although
 * Ollama names the levels per model on /api/show. The `thinking` blocks below
 * are the ones Ollama 0.40.26 builds (model/renderers/*.go, server/
 * model_thinking.go), the template lines are the ones in the GGUF files.
 *
 * Run: npx vitest run src/lib/__tests__/ollama-effort.test.ts
 */
import { describe, expect, it } from 'vitest'
import { ollamaEffortFromShow, ollamaEffortLevels } from '../ollama-effort'

const wire = (show: unknown) => ollamaEffortFromShow(show)?.wire
const levels = (show: unknown) => {
  const e = ollamaEffortFromShow(show)
  return e ? ollamaEffortLevels(e) : null
}
const named = (...values: unknown[]) => ({ capabilities: ['completion', 'thinking'], thinking: { values, default: values[values.length - 1] } })
const jinja = (template: string) => ({ capabilities: ['completion', 'thinking'], template })

describe('models whose levels Ollama names', () => {
  it('Qwen 3.8: low, medium, and Max is its xhigh', () => {
    expect(wire(named(false, 'low', 'medium', 'xhigh'))).toEqual({ low: 'low', medium: 'medium', max: 'xhigh' })
  })
  it('Qwen 4: low, high, and Max is its xhigh; off is not a level', () => {
    expect(wire(named(false, 'off', 'low', 'high', 'xhigh'))).toEqual({ low: 'low', high: 'high', max: 'xhigh' })
  })
  it('gpt-oss: the three OpenAI trained', () => {
    expect(levels(named('low', 'medium', 'high'))).toEqual(['low', 'medium', 'high'])
  })
  it('GLM 5.3: low, high, max', () => {
    expect(levels(named('low', 'high', 'max'))).toEqual(['low', 'high', 'max'])
  })
  it('Inkling 2 and DeepSeek V4.1: max is sent as max, none and minimal are no levels', () => {
    expect(wire(named(false, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')))
      .toEqual({ low: 'low', medium: 'medium', high: 'high', max: 'max' })
  })
  it('Nemotron 3.5: its shorter level, and plain on is the full one', () => {
    expect(wire(named(false, true, 'medium'))).toEqual({ medium: 'medium', max: true })
  })
  it('gpt-oss on an Ollama that names no levels yet', () => {
    expect(levels({ capabilities: ['completion', 'thinking'], details: { family: 'gptoss' }, template: '{{ .Prompt }}' })).toEqual(['low', 'medium', 'high'])
  })
  it('on and off only (Qwen 3.5, Gemma 4, LFM3, GLM 4.7): no levels', () => {
    expect(levels(named(false, true))).toBeNull()
    expect(levels(named(true))).toBeNull()
  })
})

describe('a GGUF from Hugging Face: the levels its own template checks', () => {
  it('Qwen 3.8: xhigh is refused by Ollama as a word and reached by plain on', () => {
    const t = `{%- set resolved_reasoning_effort = reasoning_effort|default('xhigh') %}
      {%- if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}`
    expect(wire(jinja(t))).toEqual({ low: 'low', medium: 'medium', max: true })
  })
  it('Qwen 4: plain on is high there, so no Max is claimed', () => {
    const t = `{%- set reasoning_effort = reasoning_effort | default(none) -%}
      {%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}`
    expect(wire(jinja(t))).toEqual({ low: 'low', high: 'high' })
  })
  it('GLM 5.3: anything else is its max', () => {
    const t = `{%- set e = reasoning_effort if reasoning_effort is defined and reasoning_effort in ['low', 'high'] else 'max' -%}`
    expect(wire(jinja(t))).toEqual({ low: 'low', high: 'high', max: true })
  })
  it('a template without the setting, or a model that does not think: no levels', () => {
    expect(levels(jinja('{% if enable_thinking %}<think>{% endif %}'))).toBeNull()
    expect(levels({ capabilities: ['completion'], template: "reasoning_effort in ['low', 'high']" })).toBeNull()
    expect(levels({})).toBeNull()
    expect(levels(null)).toBeNull()
  })
})
