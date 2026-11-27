/**
 * The "Always allow" matcher exists twice: here (lib/agent-core/command-rules.ts)
 * and in Rust (src-tauri/src/agent_approval.rs), which decides with it while
 * LU's approval guard is on (314). Both read this one fixture, so neither can
 * change its answers alone. The Rust half:
 * `the_rule_matcher_answers_the_shared_fixture_like_typescript`.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { commandAllowedByRules, splitCommandChain } from '../command-rules'

interface Fixture {
  split: { command: string; parts: string[] | null }[]
  allowed: { command: string; rules: string[]; allowed: boolean }[]
}

const root = resolve(__dirname, '../../../..')
const fixture = JSON.parse(readFileSync(resolve(__dirname, 'command-rules-fixture.json'), 'utf8')) as Fixture
const rust = readFileSync(resolve(root, 'src-tauri/src/agent_approval.rs'), 'utf8')

describe('the shared command-rule fixture', () => {
  it('is the real list, and Rust reads the same file', () => {
    expect(fixture.split.length).toBeGreaterThanOrEqual(20)
    expect(fixture.allowed.length).toBeGreaterThanOrEqual(30)
    expect(fixture.allowed.some((c) => c.allowed)).toBe(true)
    expect(fixture.allowed.some((c) => !c.allowed)).toBe(true)
    expect(rust).toContain('include_str!("../../src/lib/agent-core/__tests__/command-rules-fixture.json")')
  })

  it.each(fixture.split.map((c) => [c.command, c.parts] as const))('splits %j', (command, parts) => {
    expect(splitCommandChain(command)).toEqual(parts)
  })

  it.each(fixture.allowed.map((c) => [c.command, c.rules, c.allowed] as const))('%j under %j → %s', (command, rules, allowed) => {
    expect(commandAllowedByRules(command, rules)).toBe(allowed)
  })
})
