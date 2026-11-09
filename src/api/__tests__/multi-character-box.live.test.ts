/**
 * C55 box run: builds the graphs of the before/after comparison with LU's own
 * builder against the node list of a real ComfyUI, and writes them as JSON for
 * the box script to queue. Nothing is sent from here.
 *
 *   LIVE_PP_OBJECT_INFO=/path/object_info.json LIVE_PP_OUT=/path/out \
 *     npx vitest run src/api/__tests__/multi-character-box.live.test.ts
 *
 * Optional: LIVE_PP_MODEL (default z_image_turbo_bf16.safetensors),
 * LIVE_PP_STEPS / LIVE_PP_CFG (default 8 / 1, the Turbo template).
 */
import { describe, it, expect, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('../comfyui-nodes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui-nodes')>()
  return { ...actual, getAllNodeInfo: vi.fn() }
})
vi.mock('../backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend')>()
  return { ...actual, localFetch: vi.fn() }
})

import { buildDynamicWorkflow } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch } from '../backend'
import type { CharacterRegion } from '../character-regions'

const INFO = process.env.LIVE_PP_OBJECT_INFO
const OUT = process.env.LIVE_PP_OUT
const live = !!INFO && !!OUT && existsSync(INFO)

const MODEL = process.env.LIVE_PP_MODEL || 'z_image_turbo_bf16.safetensors'
const STEPS = Number(process.env.LIVE_PP_STEPS || 8)
const CFG = Number(process.env.LIVE_PP_CFG || 1)
const A = { file: 'char_nrxelia_zimage.safetensors', trigger: 'nrxelia' }
const B = { file: 'char_mengleng_zimage.safetensors', trigger: 'mengleng chinese girl' }
const SEEDS = [101, 202, 303]

const SCENES = [
  { id: 'cafe', scene: 'photo of two young women sitting side by side at a small cafe table, both looking at the camera, natural window light, 35mm', a: 'wearing a white blouse, smiling', b: 'wearing a black leather jacket, serious look' },
  { id: 'park', scene: 'photo of two women standing next to each other in a park in autumn, full body, golden hour', a: 'in a red coat', b: 'in a beige trench coat' },
]

describe.skipIf(!live)('C55 box graphs', () => {
  it('builds before / after for every scene and seed', async () => {
    const info = JSON.parse(readFileSync(INFO!, 'utf8'))
    vi.mocked(getAllNodeInfo).mockResolvedValue(info)
    vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => info } as never)
    mkdirSync(OUT!, { recursive: true })
    const base = {
      model: MODEL, negativePrompt: '', sampler: 'res_multistep', scheduler: 'simple',
      steps: STEPS, cfgScale: CFG, width: 1344, height: 768, batchSize: 1,
    }
    let count = 0
    for (const sc of SCENES) {
      for (const seed of SEEDS) {
        const twoInOne = `${sc.scene}. On the left ${A.trigger}, ${sc.a}. On the right ${B.trigger}, ${sc.b}`
        // Before: what a user can do today, both LoRAs on the whole model.
        const before = await buildDynamicWorkflow({ ...base, seed, prompt: twoInOne, lora: [A.file, B.file], loraStrength: [1, 1] } as never, 'zimage')
        // Reference: each character alone, to know whose face is whose.
        const soloA = await buildDynamicWorkflow({ ...base, seed, width: 832, height: 1024, prompt: `photo of ${A.trigger}, ${sc.a}, looking at the camera`, lora: [A.file], loraStrength: [1] } as never, 'zimage')
        const soloB = await buildDynamicWorkflow({ ...base, seed, width: 832, height: 1024, prompt: `photo of ${B.trigger}, ${sc.b}, looking at the camera`, lora: [B.file], loraStrength: [1] } as never, 'zimage')
        // After: each LoRA in its own area, in the three modes.
        const regions: CharacterRegion[] = [
          { lora: A.file, strength: 1, trigger: A.trigger, prompt: sc.a, area: 'left' },
          { lora: B.file, strength: 1, trigger: B.trigger, prompt: sc.b, area: 'right' },
        ]
        const cast = (characterMode: string) => buildDynamicWorkflow({ ...base, seed, prompt: sc.scene, characterRegions: regions, characterMode } as never, 'zimage')
        const areas = await cast('areas')
        const refine = await cast('refine')
        const both = await cast('areas+refine')
        for (const [name, wf] of Object.entries({ before, soloA, soloB, areas, refine, both })) {
          writeFileSync(join(OUT!, `${sc.id}-${seed}-${name}.json`), JSON.stringify(wf))
          count++
        }
      }
    }
    expect(count).toBe(SCENES.length * SEEDS.length * 6)
  })
})
