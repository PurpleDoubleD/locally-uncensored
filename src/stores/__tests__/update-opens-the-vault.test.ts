/**
 * 3.1.8: an update opens the sealed vault before it hands over.
 *
 * On Windows the agent sandbox seals LU's saved keys while it is on, and LU
 * opens them again when it quits, so an older LU reads them after a
 * downgrade. The Windows updater ends the process itself, past the quit path,
 * so the store asks Rust to do it before install(): every sandboxed command
 * ends, then the keys open. An install that fails gives the sandbox back,
 * with the keys sealed again.
 *
 * Run: npx vitest run src/stores/__tests__/update-opens-the-vault.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const calls: string[] = []

vi.mock('../../api/backend', () => ({
  isTauri: () => true,
  isLinux: () => false,
  isMacOS: () => false,
  openExternal: vi.fn(),
  backendCall: vi.fn(async (cmd: string) => {
    calls.push(`backend:${cmd}`)
    return null
  }),
}))

vi.mock('../../api/engine', () => ({
  stopBundledEngine: vi.fn(async () => {}),
  stopBundledEmbed: vi.fn(async () => {}),
}))

vi.mock('../../../package.json', () => ({ version: '2.6.5' }))

const install = vi.fn(async () => {
  calls.push('install')
})

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(async () => ({ version: '2.6.6', body: 'notes', install, download: vi.fn() })),
}))

import { useUpdateStore } from '../updateStore'

describe('an update opens the sandbox vault before it hands over', () => {
  beforeEach(() => {
    calls.length = 0
    install.mockClear()
    useUpdateStore.setState({ downloadStatus: 'downloaded', autoDownload: false, errorMessage: null })
  })

  it('asks Rust before the installer, and not again after it', async () => {
    await useUpdateStore.getState().checkForUpdate(true)
    calls.length = 0
    await useUpdateStore.getState().installAndRestart()
    expect(calls.indexOf('backend:agent_sandbox_before_update')).toBeGreaterThanOrEqual(0)
    expect(calls.indexOf('backend:agent_sandbox_before_update')).toBeLessThan(calls.indexOf('install'))
    expect(calls).not.toContain('backend:agent_sandbox_update_failed')
  })

  it('gives the sandbox back when the install fails', async () => {
    await useUpdateStore.getState().checkForUpdate(true)
    calls.length = 0
    install.mockImplementationOnce(async () => {
      calls.push('install')
      throw new Error('signature')
    })
    await useUpdateStore.getState().installAndRestart()
    expect(calls.indexOf('backend:agent_sandbox_update_failed')).toBeGreaterThan(calls.indexOf('install'))
    expect(useUpdateStore.getState().downloadStatus).toBe('error')
  })
})
