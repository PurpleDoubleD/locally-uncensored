import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { ollamaTarget } from '../ollama-address'
import { isOllamaLocal, normalizeOllamaBase, setOllamaBase } from '../../api/backend'

type Case = { raw: string; env: string; saved?: string }
const cases: Case[] = JSON.parse(readFileSync('src/lib/ollama-address-cases.json', 'utf8'))

describe('an Ollama address LU can connect to (OLLAMA_HOST=0.0.0.0)', () => {
  it.each(cases)('OLLAMA_HOST=$raw is reached at $env', ({ raw, env }) => {
    expect(ollamaTarget(raw, 'env')).toBe(env)
  })

  it.each(cases)('a saved "$raw" is read the same, and heals what LU saved itself', ({ raw, env, saved }) => {
    expect(normalizeOllamaBase(raw)).toBe(saved ?? env)
  })

  it('a second pass changes nothing: the address goes store, Rust, config and back', () => {
    for (const { raw } of cases) {
      const once = normalizeOllamaBase(raw)
      expect(normalizeOllamaBase(once)).toBe(once)
    }
  })

  it('a listen address is this computer, in IPv4 and in IPv6', () => {
    for (const raw of ['0.0.0.0', '::', '[::]:11434', '::1']) {
      setOllamaBase(raw)
      expect(isOllamaLocal(), raw).toBe(true)
    }
    setOllamaBase('192.168.1.50')
    expect(isOllamaLocal()).toBe(false)
    setOllamaBase('')
  })
})
