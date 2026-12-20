import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { remoteOnlyReason } from '../phone-engine-limits'
import { isThinkingModel, resolveThinkFlag } from '../../remote/remoteClient'

describe('models the phone engine cannot load', () => {
  it.each([
    ['unsloth/Inkling-2-Mini-GGUF', 'Inkling 2 Mini'], ['thinkingmachines_Inkling-2-Mini-Q8_0.gguf', 'Inkling 2 Mini'],
    ['Inkling 2 Mini', 'Inkling 2 Mini'], ['inkling2-mini', 'Inkling 2 Mini'],
    ['meta-models/Muse-Glimmer-1.5-30B-GGUF', 'Muse Glimmer'], ['Muse-Glimmer-1.5-30B-UD-IQ2_XXS.gguf', 'Muse Glimmer'],
    ['Muse Glimmer 1.5 30B Q4_K', 'Muse Glimmer'],
  ])('does not offer %s for the local engine', (name, model) => {
    expect(remoteOnlyReason(name)).toBe(`${model} does not run on this phone. Use it through Remote from your computer.`)
  })

  it.each(['Qwen3.5-4B-Q8_0.gguf', 'Gemma-4-E2B', 'inkwell-7b', null, undefined, ''])('leaves %s alone', (name) => {
    expect(remoteOnlyReason(name)).toBeNull()
  })

  it('says the same sentence in the app and in the engine', () => {
    const rust = readFileSync(join(process.cwd(), 'src-tauri/src/commands/engine_inproc.rs'), 'utf8')
    for (const name of ['Inkling 2 Mini', 'Muse Glimmer 1.5']) expect(rust).toContain(`"${remoteOnlyReason(name)}"`)
  })

  it.each(['inkling-2-mini', 'inkling-2-mini:26b-a5b', 'thinkingmachines_Inkling-2-Mini-Q3_K_S', 'Inkling-2-Mini-UD-Q4_K_M',
    'muse-glimmer-1.5:30b', 'Muse-Glimmer-1.5-30B-INT4-Q4_K'])(
    'can think through Remote as %s',
    (name) => {
      expect(isThinkingModel(name)).toBe(true)
      expect(resolveThinkFlag(name, true)).toBe(true)
      expect(resolveThinkFlag(name, false)).toBe(false)
    },
  )
})
