/**
 * Max, and Think on, against the templates the LU Engine really loads.
 *
 * Every list below is what llama.cpp b12977 (the pin) answered on /props with
 * the chat template of that model on 30.12.2026.
 *
 * Run: npx vitest run src/lib/__tests__/template-rungs.test.ts
 */
import { describe, expect, it } from 'vitest'
import { budgetServerLevels, effortThatSwitchesOn, reportsEffortLevels, templateRungFor, templateRungs, templateThinks } from '../local-effort'

const T = {
  qwen38: { levels: ['low', 'medium', 'xhigh'], rejected: ['minimal', 'high', 'max'] },
  qwen4: { levels: ['low', 'high', 'xhigh'], rejected: ['minimal', 'medium', 'max'] },
  glm53: { levels: ['low', 'high'], rejected: [] },
  glm52: { levels: ['high'], rejected: [] },
  deepseekV4: { levels: ['high', 'max'], rejected: [] },
  gptOss: { levels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], rejected: [] },
  inkling2: { levels: ['none', 'minimal', 'low', 'medium', 'high', 'max'], rejected: [] },
  granite42: { levels: ['low'], rejected: [] },
  mistral4: { levels: ['none', 'high'], rejected: ['minimal', 'low', 'medium', 'xhigh', 'max'] },
}
const row = (r: { levels: string[]; rejected: string[] }) => ['low', 'medium', 'high', 'max'].map((l) => templateRungFor(l, r))

describe('the word each level becomes', () => {
  it.each([
    ['Qwen 3.8', T.qwen38, ['low', 'medium', 'xhigh', 'xhigh']],
    ['Qwen 4', T.qwen4, ['low', 'high', 'high', 'xhigh']],
    ['GLM 5.3', T.glm53, ['low', 'high', 'high', undefined]],
    ['GLM 5.2', T.glm52, ['high', 'high', 'high', undefined]],
    ['DeepSeek V4', T.deepseekV4, [undefined, 'high', 'high', 'max']],
    ['gpt-oss', T.gptOss, ['low', 'medium', 'high', 'high']],
    ['Inkling 2', T.inkling2, ['low', 'medium', 'high', 'max']],
    ['Granite 4.2', T.granite42, ['low', undefined, undefined, undefined]],
    ['Mistral 4', T.mistral4, ['high', 'high', 'high', 'high']],
  ] as const)('%s', (_name, rungs, words) => {
    expect(row({ levels: [...rungs.levels], rejected: [...rungs.rejected] })).toEqual(words)
  })

  it('no word the template refuses ever goes out', () => {
    for (const r of Object.values(T)) for (const w of row(r)) expect(r.rejected).not.toContain(w)
  })

  it('a server that lists no refusals: Max as before, by way of High', () => {
    expect(templateRungFor('max', { levels: ['low', 'medium', 'xhigh'] })).toBe('xhigh')
    expect(templateRungFor('max', undefined)).toBe('high')
  })
})

it('Think on names the word only where the effort is the switch', () => {
  expect(effortThatSwitchesOn(T.mistral4)).toBe('high')
  for (const [name, r] of Object.entries(T)) if (name !== 'mistral4') expect(effortThatSwitchesOn(r), name).toBeUndefined()
  expect(effortThatSwitchesOn(undefined)).toBeUndefined()
})

it('the levels offered: four by way of the budget, three on gpt-oss, none without thinking', () => {
  const props = (chat_template: string, levels: string[]) => ({ chat_template, chat_template_caps: { reasoning_effort_levels: levels } })
  expect(budgetServerLevels(props('<think>', []))).toEqual(['low', 'medium', 'high', 'max'])
  expect(budgetServerLevels(props('reasoning_effort', T.qwen38.levels))).toEqual(['low', 'medium', 'high', 'max'])
  expect(budgetServerLevels(props('reasoning_effort', T.inkling2.levels))).toEqual(['low', 'medium', 'high', 'max'])
  expect(budgetServerLevels(props('reasoning_effort', T.gptOss.levels))).toEqual(['low', 'medium', 'high'])
  expect(budgetServerLevels(props('<|user|>', []))).toEqual([])
  expect(budgetServerLevels({})).toBeUndefined()
})

it('reads /props', () => {
  const props = { chat_template: '<think>', chat_template_caps: { reasoning_effort_levels: ['low'], reasoning_effort_rejected: ['max'] } }
  expect(templateRungs(props)).toEqual({ levels: ['low'], rejected: ['max'] })
  expect(reportsEffortLevels(props)).toBe(true)
  expect(reportsEffortLevels({ chat_template_caps: { reasoning_effort_levels: [] } })).toBe(true)
  expect(reportsEffortLevels({ chat_template_caps: { supports_tools: true } })).toBe(false)
  expect(templateThinks(props)).toBe(true)
  expect(templateThinks({ chat_template: '<|channel>thought' })).toBe(true)
  expect(templateThinks({ chat_template: '<|im_start|>{{ message.role }}' })).toBe(false)
  expect(templateThinks({})).toBeUndefined()
})
