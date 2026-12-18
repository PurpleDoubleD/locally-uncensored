/**
 * Rapid-MLX (raullenchai/Rapid-MLX) as a backend. Its README: `rapid-mlx serve
 * <model> --port 8000` serves the OpenAI compatible API on 127.0.0.1:8000/v1,
 * with no key needed locally. So it is a local preset like LM Studio, found by
 * the same startup probe.
 *
 * Run: npx vitest run src/api/__tests__/rapid-mlx-is-a-local-preset.test.ts
 */
import { describe, it, expect } from 'vitest'
import { PROVIDER_PRESETS } from '../providers/types'
import { PROBE_TARGETS } from '../../lib/backend-detector'

describe('Rapid-MLX', () => {
  it('is a local OpenAI compatible preset on its documented address', () => {
    expect(PROVIDER_PRESETS.find((p) => p.id === 'rapid-mlx')).toEqual({
      id: 'rapid-mlx', name: 'Rapid-MLX', providerId: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', isLocal: true,
    })
  })

  it('is looked for at startup, at its models list', () => {
    const t = PROBE_TARGETS.find((p) => p.id === 'rapid-mlx')!
    expect(t).toBeDefined()
    expect(`${t.baseUrl}/models`).toBe('http://127.0.0.1:8000/v1/models')
  })

  it('a saved Rapid-MLX slot is not taken for the vLLM preset', () => {
    // ProviderConfig matches a saved slot by name or by address, first hit wins,
    // and vLLM comes earlier on localhost:8000. The address must differ.
    const saved = { name: 'Rapid-MLX', baseUrl: 'http://127.0.0.1:8000/v1' }
    const hit = PROVIDER_PRESETS.find((p) => p.providerId === 'openai' && (p.name === saved.name || p.baseUrl === saved.baseUrl))
    expect(hit?.id).toBe('rapid-mlx')
  })

  it('NEGATIVE CONTROL: it asks for no key and no other preset moved', () => {
    expect(PROVIDER_PRESETS.find((p) => p.id === 'rapid-mlx')).not.toHaveProperty('placeholder')
    expect(PROVIDER_PRESETS.find((p) => p.id === 'vllm')!.baseUrl).toBe('http://localhost:8000/v1')
    expect(PROVIDER_PRESETS.find((p) => p.id === 'lmstudio')!.baseUrl).toBe('http://localhost:1234/v1')
  })
})
