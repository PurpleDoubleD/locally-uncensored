/**
 * Stop during a running command reads "Stopped", not "Declined" (3.1.8, B1).
 *
 * The purple run of 3.1.8: the agent ran `ping -t 127.0.0.1`, the user pressed
 * Stop, the whole process tree ended, and the row said "Declined: run" with
 * "Aborted while running" under it. Nobody declined anything: the executor
 * marks a stopped call `rejected`, the same status a no on a card gets, and the
 * head only looked at the status.
 *
 * This file runs that case through the real executor (a command that only ends
 * when the run's signal fires) and reads the head the row shows for it.
 */
import { describe, expect, it } from 'vitest'
import { executeParallel, APPROVE_ALL, type ExecutorRuntime } from '../../api/agents/tool-executor'
import { toolCallTitle } from '../tool-call-title'

const runtime = (execute: ExecutorRuntime['execute']): ExecutorRuntime => ({
  getTool: (name) => ({ name }),
  execute,
  awaitApproval: APPROVE_ALL,
})

describe('Stop during a running command', () => {
  it('the row reads "Stopped: run", like the purple ping -t', async () => {
    const ctrl = new AbortController()
    let started!: () => void
    const running = new Promise<void>((r) => { started = r })
    const pending = executeParallel(
      [{ id: 'ping', toolName: 'shell_execute', args: { command: 'ping -t 127.0.0.1' } }],
      runtime((_n, _a, _r, signal) => new Promise<string>((_resolve, reject) => {
        started()
        signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })),
      { abortSignal: ctrl.signal },
    )
    await running
    ctrl.abort()
    const [result] = await pending

    // What the executor hands back for a stopped call (unchanged).
    expect(result.status).toBe('rejected')
    expect(result.error).toBe('Aborted while running')

    // What the row shows: the same call as ToolCallBlock passes it.
    const head = toolCallTitle('shell_execute', { command: 'ping -t 127.0.0.1' }, result.status, undefined, result.result ?? result.error)
    expect(head.verb).toBe('Stopped: run')
    expect(head.target).toBe('ping -t 127.0.0.1')
  })

  it('a call Stop caught before it started reads Stopped too', () => {
    expect(toolCallTitle('file_write', { path: 'a.txt' }, 'rejected', undefined, 'Aborted before dispatch').verb).toBe('Stopped: write')
  })

  it('a no on the card still reads Declined', () => {
    expect(toolCallTitle('shell_execute', { command: 'rm x' }, 'rejected', undefined, 'User rejected tool call').verb).toBe('Declined: run')
    expect(toolCallTitle('shell_execute', { command: 'rm x' }, 'rejected').verb).toBe('Declined: run')
  })

  it('the status a stopped workflow step carries reads Stopped', () => {
    expect(toolCallTitle('shell_execute', { command: 'ls' }, 'stopped').verb).toBe('Stopped: run')
  })
})
