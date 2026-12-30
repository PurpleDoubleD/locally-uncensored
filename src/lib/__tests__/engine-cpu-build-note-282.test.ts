/**
 * GH #282 (Ryzen AI 9 365, Zen 5): the LU Engine's best processor build died on
 * an illegal instruction and LU took a simpler one. That is said once, on the
 * same line every other engine event uses.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { announceEngineCpuFallback, engineCpuFallbackKey, engineStandingNote, __resetEngineCpuFallbackNote } from '../engine-offload'
import { useLuEngineSwitchStore } from '../../stores/luEngineSwitchStore'

const rust = readFileSync(resolve(__dirname, '../../../src-tauri/src/commands/engine_cpu.rs'), 'utf8')
const NOTE = /SIMPLER_BUILD_NOTE: &str = "([^"]+)"/.exec(rust)![1]
const running = { running: true, port: 8127, model_path: '/m/qwen.gguf', cpuOnly: false, gpuLayers: null }

beforeEach(() => {
  __resetEngineCpuFallbackNote()
  useLuEngineSwitchStore.setState({ note: null } as never)
})

describe('a simpler processor build took over', () => {
  it('is announced once and not on every status read', () => {
    let said: string[] = []
    const stop = useLuEngineSwitchStore.subscribe((s) => { said.push(JSON.stringify(s)) })
    announceEngineCpuFallback({ ...running, cpuBuildNote: NOTE })
    expect(said.join()).toContain(NOTE)
    said = []
    announceEngineCpuFallback({ ...running, cpuBuildNote: NOTE })
    expect(said).toEqual([])
    stop()
  })
  it('stands beside the other notes and is silent without one', () => {
    expect(engineStandingNote({ ...running, cpuBuildNote: NOTE, memoryNote: 'Tight fit.' })).toBe(`${NOTE} Tight fit.`)
    expect(engineCpuFallbackKey({ ...running, cpuBuildNote: null })).toBeNull()
  })
  it('says what happened without naming instruction sets', () => {
    expect(NOTE).toMatch(/crashed on this computer/)
    expect(NOTE).not.toMatch(/AVX|SIGILL|0x|illegal/i)
  })
})
