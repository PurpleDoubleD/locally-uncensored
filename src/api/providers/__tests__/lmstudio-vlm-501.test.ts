/**
 * GitHub #501: LM Studio lists a vision model with the type "vlm", the
 * capabilities do not name vision, and LU told the agent that the model
 * cannot read pictures. LU had never read either field.
 *
 * The LM Studio bodies follow the REST docs (lmstudio.ai/docs/developer/rest,
 * endpoints for /api/v0/models, list for /api/v1/models, read 01.01.2027).
 * The llama.cpp and KoboldCpp bodies follow their server sources.
 *
 * Run: npx vitest run src/api/providers/__tests__/lmstudio-vlm-501.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cloudModelRow } from '../../../lib/cloud-model-row'
import { declaredVision, modelNameSuggestsVision } from '../../../lib/model-compatibility'

const MUSE = 'muse-glimmer-1.5-30b-uncensored'
const TEXT_GEMMA = 'gemma-3-4b-it-abliterated'

const v0Row = (id: string, type: string, extra: Record<string, unknown> = {}) => ({
  id, object: 'model', type, publisher: 'lab', arch: 'x', compatibility_type: 'gguf', quantization: 'Q4_K_M', state: 'not-loaded', max_context_length: 32768, ...extra,
})
const v1Row = (key: string, capabilities?: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'llm', publisher: 'lab', key, display_name: key, quantization: { name: 'Q4_K_M', bits_per_weight: 4 }, size_bytes: 1, params_string: '30B',
  loaded_instances: [], max_context_length: 32768, format: 'gguf', ...(capabilities ? { capabilities } : {}), ...extra,
})

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const notFound = { ok: false, status: 404, json: async () => ({}), text: async () => '' }

let answers: Record<string, unknown>
let requested: string[]

async function makeProvider(extraModelIds?: Record<string, string[]>) {
  vi.resetModules()
  vi.doMock('../../backend', () => ({
    localFetch: vi.fn(async (url: string) => {
      const path = new URL(url).pathname
      requested.push(path)
      return path in answers ? ok(answers[path]) : notFound
    }),
    localFetchStream: vi.fn(),
    backendCall: vi.fn(),
    isPrivateOrLanHost: (host: string) => host === 'localhost',
    isDirectFetchAllowed: () => true,
    hostnameOf: (url: string) => new URL(url).hostname,
    ensureProxyAllowsHost: vi.fn(),
    isTauri: () => false,
  }))
  vi.doMock('../../builtin-ensure', () => ({ ensureBuiltinEngineAlive: vi.fn(), explainDeadEngine: (e: unknown) => e }))
  const { useSettingsStore } = await import('../../../stores/settingsStore')
  if (extraModelIds) useSettingsStore.getState().updateSettings({ extraModelIds } as never)
  const mod = await import('../openai-provider')
  // listedModels reads /v1/models with the page's own fetch on a direct host.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ok(answers[new URL(url).pathname] ?? { data: [] })))
  return new mod.OpenAIProvider({ id: 'openai', name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', apiKey: '', enabled: true, isLocal: true })
}

const list = (...ids: string[]) => ({ object: 'list', data: ids.map((id) => ({ id, object: 'model', owned_by: 'organization_owner' })) })

beforeEach(() => { answers = {}; requested = [] })
afterEach(() => {
  vi.doUnmock('../../backend')
  vi.doUnmock('../../builtin-ensure')
  vi.unstubAllGlobals()
  vi.resetModules()
})

const visionOf = async (p: Awaited<ReturnType<typeof makeProvider>>) =>
  Object.fromEntries((await p.listModels()).map((m) => [m.id, declaredVision(cloudModelRow(m))]))

describe('#501: LM Studio answers the picture question, not the model name', () => {
  it('the reported model: type "vlm", vision missing from the capabilities', async () => {
    expect(modelNameSuggestsVision(MUSE)).toBe(false)
    answers = {
      '/v1/models': list(MUSE),
      '/api/v0/models': { object: 'list', data: [v0Row(MUSE, 'vlm', { capabilities: ['tool_use'] })] },
      '/api/v1/models': { models: [v1Row(MUSE, { vision: false, trained_for_tool_use: true })] },
    }
    const p = await makeProvider()
    expect(await visionOf(p)).toEqual({ [MUSE]: true })
    expect((await p.listModels())[0].supportsTools).toBe(true)
  })

  it('v1 alone is enough, and a loaded instance and a variant answer like their model', async () => {
    answers = {
      '/v1/models': list('lab/seer', 'seer:2', 'lab/seer@q8_0', 'lab/plain'),
      '/api/v1/models': { models: [
        v1Row('lab/seer', { vision: true, trained_for_tool_use: true }, { loaded_instances: [{ id: 'seer:2', config: {} }], variants: ['lab/seer@q4_k_m', 'lab/seer@q8_0'] }),
        v1Row('lab/plain', { vision: false, trained_for_tool_use: false }),
      ] },
    }
    expect(await visionOf(await makeProvider())).toEqual({ 'lab/seer': true, 'seer:2': true, 'lab/seer@q8_0': true, 'lab/plain': false })
  })

  it('a text-only conversion of a vision family is a clear no, in spite of its name', async () => {
    expect(modelNameSuggestsVision(TEXT_GEMMA)).toBe(true)
    answers = {
      '/v1/models': list(TEXT_GEMMA),
      '/api/v0/models': { data: [v0Row(TEXT_GEMMA, 'llm')] },
      '/api/v1/models': { models: [v1Row(TEXT_GEMMA, { vision: false, trained_for_tool_use: false })] },
    }
    expect(await visionOf(await makeProvider())).toEqual({ [TEXT_GEMMA]: false })
  })

  it('the type "llm" alone is no answer, and a yes next to it counts', async () => {
    answers = {
      '/v1/models': list('quiet', 'seer'),
      '/api/v0/models': { data: [v0Row('quiet', 'llm', { capabilities: ['tool_use'] }), v0Row('seer', 'llm')] },
      '/api/v1/models': { models: [v1Row('seer', { vision: true, trained_for_tool_use: true })] },
    }
    expect(await visionOf(await makeProvider())).toEqual({ quiet: undefined, seer: true })
  })

  it('a type LU does not know and a row without capabilities stay unanswered', async () => {
    answers = {
      '/v1/models': list('new-kind'),
      '/api/v0/models': { data: [v0Row('new-kind', 'something')] },
      '/api/v1/models': { models: [v1Row('new-kind')] },
    }
    expect(await visionOf(await makeProvider())).toEqual({ 'new-kind': undefined })
  })

  it('a model added within the five minutes is asked for again', async () => {
    answers = { '/v1/models': list('old'), '/api/v0/models': { data: [v0Row('old', 'llm')] } }
    const p = await makeProvider()
    await p.listModels()
    answers = { '/v1/models': list('old', MUSE), '/api/v0/models': { data: [v0Row('old', 'llm'), v0Row(MUSE, 'vlm')] } }
    expect(await visionOf(p)).toEqual({ old: undefined, [MUSE]: true })
  })

  it('asks the listings once, however many models there are', async () => {
    answers = { '/v1/models': list('a', 'b', 'c'), '/api/v0/models': { data: ['a', 'b', 'c'].map((id) => v0Row(id, 'vlm')) } }
    const p = await makeProvider()
    await p.listModels()
    await p.listModels()
    expect(requested.filter((u) => u === '/api/v0/models')).toHaveLength(1)
    expect(requested.filter((u) => u === '/api/v1/models')).toHaveLength(1)
  })

  it('an id the user added by hand gets LM Studio\'s answer too', async () => {
    answers = { '/v1/models': list('old'), '/api/v0/models': { data: [v0Row('old', 'llm'), v0Row(MUSE, 'vlm')] } }
    const { endpointKey } = await import('../../../lib/extra-model-ids')
    const p = await makeProvider({ [endpointKey('http://localhost:1234/v1')]: [MUSE] })
    expect((await visionOf(p))[MUSE]).toBe(true)
  })
})

describe('#501: all three ways a picture reaches the model follow that answer', () => {
  const ways = async () => {
    vi.doMock('../../comfyui', () => ({ fetchComfyImageBase64: async () => 'QQ==' }))
    const { buildVisionFeedback } = await import('../../vision-feedback')
    const { parkFrame, frameMarker } = await import('../../../lib/computer/frames')
    const { COMPUTER_USE_TOOL_NAME } = await import('../../../lib/computer/prompt')
    const { parkPicture, pictureMarker, IMAGE_READ_TOOL } = await import('../../../lib/agent-read-image')
    return async (model: string, declared: boolean | undefined) => {
      const picture = { data: 'QQ==', mimeType: 'image/png' }
      parkFrame(7, picture)
      const results: [string, string][] = [
        [IMAGE_READ_TOOL, `Opened ${pictureMarker(parkPicture({ ...picture, name: 'a.png' }))}`],
        ['image_generate', 'Image generated: cat.png (prompt: "a cat")\nhttp://127.0.0.1:8188/view?filename=cat.png&type=output'],
        [COMPUTER_USE_TOOL_NAME, `Done. ${frameMarker(7)}`],
      ]
      const got: number[] = []
      for (const [tool, result] of results) got.push((await buildVisionFeedback(model, tool, result, 'openai', declared, true))?.images.length ?? 0)
      return got
    }
  }
  afterEach(() => vi.doUnmock('../../comfyui'))

  it.each([['vlm', [1, 1, 1]], ['llm', [0, 0, 0]]] as const)('type "%s" with vision: false in the capabilities', async (type, expected) => {
    answers = {
      '/v1/models': list(MUSE),
      '/api/v0/models': { data: [v0Row(MUSE, type)] },
      '/api/v1/models': { models: [v1Row(MUSE, { vision: false, trained_for_tool_use: true })] },
    }
    const declared = (await visionOf(await makeProvider()))[MUSE]
    expect(await (await ways())(MUSE, declared)).toEqual(expected)
  })
})

describe('the other local servers', () => {
  it('llama.cpp: the listing says yes and no', async () => {
    const row = (id: string, input: string[]) => ({ id, object: 'model', architecture: { input_modalities: input, output_modalities: ['text'] } })
    answers = { '/v1/models': { data: [row('seer', ['text', 'image']), row(TEXT_GEMMA, ['text'])] } }
    expect(await visionOf(await makeProvider())).toEqual({ seer: true, [TEXT_GEMMA]: false })
  })

  it.each([true, false])('an older llama.cpp and KoboldCpp: /props says %s for the one loaded model', async (vision) => {
    answers = { '/v1/models': list('my-finetune'), '/props': { total_slots: 1, chat_template: '', modalities: { vision, audio: false } } }
    expect(await visionOf(await makeProvider())).toEqual({ 'my-finetune': vision })
  })

  it('/props is not stretched over several models', async () => {
    answers = { '/v1/models': list('a', 'b'), '/props': { modalities: { vision: true } } }
    expect(await visionOf(await makeProvider())).toEqual({ a: undefined, b: undefined })
  })

  it('a server that says nothing (vLLM) leaves the question open', async () => {
    answers = { '/v1/models': list('my-finetune') }
    expect(await visionOf(await makeProvider())).toEqual({ 'my-finetune': undefined })
  })
})
