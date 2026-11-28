// A22 (Discord, 12.11.2026): Gemma 4 12B Abliterated said "This model
// can't read images" while its image part (mmproj) lay next to it. The LU
// Engine ran the model without the part; a restart fixed it.
//
// Run: npx vitest run src/api/__tests__/a22-image-part-reload.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const engine = vi.hoisted(() => ({
  vision: false,
  imagePart: true,
  /** What a restart gives: the part fits now, or still not. */
  fitsOnRestart: true,
  imageNote: 'Loaded without image input: the graphics memory has no room for the image part next to the model. A smaller context makes room.' as string | null,
  swaps: [] as string[],
  stops: 0,
  tunings: [] as unknown[],
  swapArgs: [] as Array<Record<string, unknown>>,
  /** W60: what LM Studio holds, and what the app was asked to do with it. */
  lmsLoaded: [] as string[],
  lmsUnloads: 0,
  calls: [] as string[],
}))

vi.mock('../backend', () => ({
  isTauri: () => true,
  backendCall: vi.fn(async (cmd: string, args?: { modelPath?: string }) => {
    engine.calls.push(cmd)
    if (cmd === 'lmstudio_list_loaded') return { loaded: engine.lmsLoaded, readable: true }
    if (cmd === 'lmstudio_unload_model') { engine.lmsUnloads++; engine.lmsLoaded = []; return null }
    if (cmd === 'list_bundled_models') {
      return {
        dir: '/models',
        models: [
          { name: 'gemma-4-12b-it-abliterated-Q4_K_M', path: '/models/gemma-4-12b-it-abliterated-Q4_K_M.gguf', size: 1, loaded: true, vision: engine.vision, imagePart: engine.imagePart, ctx_train: 131072 },
          { name: 'other', path: '/models/other.gguf', size: 1, loaded: false, vision: false, imagePart: false },
        ],
      }
    }
    if (cmd === 'bundled_engine_status') return { running: true, healthy: true, port: 8127, ctx: 32768, ctxRequested: 32768, imageNote: engine.vision ? null : engine.imageNote }
    if (cmd === 'stop_bundled_engine') { engine.stops++; return null }
    if (cmd === 'swap_bundled_model') {
      engine.swaps.push(args!.modelPath!)
      engine.tunings.push((args as { tuning?: unknown }).tuning)
      engine.swapArgs.push(args as Record<string, unknown>)
      if (engine.fitsOnRestart) engine.vision = true
      return { status: 'ok', port: 8127, model_path: args!.modelPath }
    }
    throw new Error(`unexpected ${cmd}`)
  }),
}))

import { __resetImagePartReloads, ensureImagePartLoaded, explainImageRefusal, imagePartState } from '../image-part-heal'
import { useProviderStore } from '../../stores/providerStore'
import { MULTIMODAL_UNSUPPORTED_MESSAGE, isMultimodalUnsupportedError } from '../../lib/ollama-errors'
import { setChatBackendsRestore } from '../../lib/chat-backends-gate'

const MODEL = 'openai::gemma-4-12b-it-abliterated-Q4_K_M'

beforeEach(() => {
  engine.vision = false
  engine.imagePart = true
  engine.fitsOnRestart = true
  engine.swaps = []
  engine.stops = 0
  engine.tunings = []
  engine.swapArgs = []
  engine.lmsLoaded = []
  engine.lmsUnloads = 0
  engine.calls = []
  setChatBackendsRestore(null)
  __resetImagePartReloads()
  useProviderStore.setState((s) => ({ providers: { ...s.providers, openai: { ...s.providers.openai, enabled: true, managed: true } } }) as never)
})

describe('A22: the image part of a vision model on the LU Engine', () => {
  it('sees that the part is on disk but not loaded, and why', async () => {
    const st = await imagePartState(MODEL)
    expect(st.kind).toBe('not-loaded')
    expect(st.kind === 'not-loaded' && st.note).toMatch(/no room for the image part/)
  })

  it('before a send with a picture, restarts the engine with the part', async () => {
    const said: string[] = []
    const st = await ensureImagePartLoaded(MODEL, (m) => said.push(m))
    expect(engine.swaps).toEqual(['/models/gemma-4-12b-it-abliterated-Q4_K_M.gguf'])
    expect(said).toEqual(['gemma-4-12b-it-abliterated-Q4_K_M'])
    expect(st.kind).toBe('sees')
    // Pinned without its part: stopped first, or the start is a no-op.
    expect(engine.stops).toBe(1)
    // The 32K context the engine held survives the reload.
    expect((engine.tunings[0] as { ctx?: number })?.ctx).toBe(32768)
  })

  it('a part that still does not fit is not reloaded on every picture', async () => {
    engine.fitsOnRestart = false
    expect((await ensureImagePartLoaded(MODEL)).kind).toBe('not-loaded')
    expect((await ensureImagePartLoaded(MODEL)).kind).toBe('not-loaded')
    expect(engine.swaps).toHaveLength(1)
  })

  it('started before the part was downloaded (no note): restarts without a stop', async () => {
    engine.imageNote = null
    expect((await ensureImagePartLoaded(MODEL)).kind).toBe('sees')
    expect(engine.stops).toBe(0)
    expect(engine.swaps).toHaveLength(1)
    engine.imageNote = 'Loaded without image input: the graphics memory has no room for the image part next to the model. A smaller context makes room.'
  })

  it('a model that already sees is left alone', async () => {
    engine.vision = true
    expect((await ensureImagePartLoaded(MODEL)).kind).toBe('sees')
    expect(engine.swaps).toEqual([])
  })

  it('a refusal names the true reason and the reload, not "can\'t read images"', async () => {
    const msg = await explainImageRefusal(MODEL)
    expect(msg).not.toBe(MULTIMODAL_UNSUPPORTED_MESSAGE)
    expect(msg).toMatch(/was running without its image part \(mmproj\)\. LU has loaded it again/)
    expect(engine.swaps).toHaveLength(1)
  })

  it('when the part still does not fit, says why and what helps', async () => {
    engine.fitsOnRestart = false
    const msg = await explainImageRefusal(MODEL)
    expect(msg).toMatch(/can read images, but the LU Engine is running it without its image part \(mmproj\): the graphics memory has no room/)
    expect(msg).toMatch(/Lower the context/)
  })

  it('a model with no image part installed says so', async () => {
    engine.imagePart = false
    const msg = await explainImageRefusal(MODEL)
    expect(msg).toMatch(/^No image part installed: /)
    expect(engine.swaps).toEqual([])
  })

  it('Ollama, cloud and an unmanaged slot keep the old sentence and are not touched', async () => {
    expect(await explainImageRefusal('ollama::gemma3:12b')).toBe(MULTIMODAL_UNSUPPORTED_MESSAGE)
    expect(await explainImageRefusal('lu-cloud::some-model')).toBe(MULTIMODAL_UNSUPPORTED_MESSAGE)
    useProviderStore.setState((s) => ({ providers: { ...s.providers, openai: { ...s.providers.openai, managed: false } } }) as never)
    expect(await explainImageRefusal(MODEL)).toBe(MULTIMODAL_UNSUPPORTED_MESSAGE)
    expect(engine.swaps).toEqual([])
  })
})

describe('A22: the refusal of the real llama-server', () => {
  it('is the one the chat recognises (measured 13.11.2026, llama.cpp 8642541, LFM3 VL 2B without --mmproj)', () => {
    const real = '{"error":{"code":500,"message":"image input is not supported - hint: if this is unexpected, you may need to provide the mmproj","type":"server_error"}}'
    expect(isMultimodalUnsupportedError(real)).toBe(true)
  })
})

describe('W60: a picture frees the graphics memory it needs', () => {
  it('the reload for a picture asks the engine to keep the part, also at the cost of layers', async () => {
    await ensureImagePartLoaded(MODEL)
    expect(engine.swapArgs[0]?.imageFirst).toBe(true)
  })

  it('making room is the engine start\'s step: the reload unloads nothing itself', async () => {
    // 3.1.4: one way for every run (vram_room.rs). LM Studio's models go in
    // the engine start, and only when the model does not fit beside them.
    engine.lmsLoaded = ['qwen3-14b']
    await ensureImagePartLoaded(MODEL)
    expect(engine.lmsUnloads).toBe(0)
    expect(engine.calls).not.toContain('lmstudio_unload_model')
    expect(engine.calls).not.toContain('offload_local_models')
  })

  it('a render that parked the chat model gives it back before the check', async () => {
    // The restore brings the engine back with its part, the way the
    // hand-off reloads the chat engine. Checked before it, the engine would
    // look absent and the picture would go to a model that cannot see.
    let restored = false
    setChatBackendsRestore(async () => {
      restored = true
      engine.vision = true
      setChatBackendsRestore(null)
    })
    const st = await ensureImagePartLoaded(MODEL)
    expect(restored).toBe(true)
    expect(st.kind).toBe('sees')
    expect(engine.swaps).toEqual([])
  })

  it('when the card is really too small, the message says what LU already freed', async () => {
    engine.fitsOnRestart = false
    const msg = await explainImageRefusal(MODEL)
    expect(msg).toMatch(/unloaded the other models on the graphics card \(ComfyUI, Ollama, LM Studio\), loaded it again, and it still does not fit/)
    expect(msg).toMatch(/Lower the context/)
  })

  it('the agent keeps the pictures for a model whose part is installed but was left out', async () => {
    // Before W60 the agent with Create on dropped them for such a model, and
    // the heal that would have loaded the part never ran.
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('src/hooks/useAgentChat.ts', 'utf8')
    expect(src).toMatch(/const seesImages = \(activeMeta as \{ imagePartInstalled\?: boolean \} \| undefined\)\?\.imagePartInstalled === true/)
  })

  it('a send without a picture never reaches any of this', async () => {
    // The callers only call ensureImagePartLoaded for a message with images
    // (useChat, useAgentChat). Pinned in the source, so it stays that way.
    const { readFileSync } = await import('node:fs')
    for (const f of ['src/hooks/useChat.ts', 'src/hooks/useAgentChat.ts']) {
      const src = readFileSync(f, 'utf8')
      expect(src).toMatch(/images\?\.length\)\)\s*\{\s*\n\s*await ensureImagePartLoaded/)
    }
  })
})
