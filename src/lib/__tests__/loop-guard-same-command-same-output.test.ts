/**
 * GH #334, Fehler 2 (13.12.2026): the Code tab ran the same check for about
 * 25 minutes. Every step killed the server, deleted the test database,
 * started it again and asked it with curl. Every step wrote a few words about
 * what it saw, every step succeeded, the answer never changed, and the plan
 * stayed at step 1 of 3. The loop guard never said a word.
 *
 * Why nothing fired, detector by detector:
 *  - 1 needs byte-identical batches. The command kills the server by its
 *    process number, and that number is new every round.
 *  - 5 and 6 count failures. Every round succeeded.
 *  - 8 counts only silent near-copies, and the model wrote new words each
 *    step (that is deliberate: "a line with real news each step keeps it
 *    out", c83-a-chatty-loop-is-still-a-loop.test.ts).
 *  - 2, 3 and 9 look at reads and searches, not at a command that runs.
 *
 * The signal the reporter named is the one that was missing: the same
 * command with the same output, again and again, with nothing changed in
 * between and no step of the plan done.
 */
import { describe, it, expect } from 'vitest'
import { AgentLoopGuard } from '../agent-loop-guard'

const PLAN = [
  'The server answers, the health check is fine. Let me restart it clean and check again.',
  'Still the same answer from the endpoint. I will reset the database and try once more.',
  'Health returns ok and items is empty, as expected. Running the full restart again to confirm.',
  'Good, it responds. To be sure the fresh database works I restart once more.',
  'The response matches. One more clean restart to make sure nothing is cached.',
  'Same result as before, restarting the service to verify the startup path.',
  'The check passes. Restarting again so the test database is definitely new.',
  'Everything answers as it should. Doing the reset and check one more time.',
]

function round(g: AgentLoopGuard, i: number) {
  const pid = 40_000 + i * 17
  const command = `kill ${pid}; rm -f test.db; python3 server.py --port 8080 & sleep 1; curl -s localhost:8080/health`
  g.recordNarration(PLAN[i % PLAN.length])
  const before = g.recordBatch([{ name: 'shell_execute', args: JSON.stringify({ command }) }])
  if (before.action === 'halt') return before
  return g.recordResults([{
    name: 'shell_execute',
    failed: false,
    args: { command },
    output: `[1] ${pid + 17}\nServing on 127.0.0.1:8080 (pid ${pid + 17})\n{"status": "ok", "items": 0, "db": "test.db"}\n`,
  }])
}

describe('detector 10: the same command with the same output', () => {
  it('the #334 loop: steered on the third round, halted on the fifth', () => {
    const g = new AgentLoopGuard()
    const verdicts: string[] = []
    for (let i = 0; i < 30; i++) {
      const v = round(g, i)
      verdicts.push(v.action)
      if (v.action === 'halt') break
    }
    expect(verdicts).toEqual(['ok', 'ok', 'steer', 'ok', 'halt'])
  })

  it('the steer names the command and says the output did not change', () => {
    const g = new AgentLoopGuard()
    round(g, 0)
    round(g, 1)
    const v = round(g, 2)
    expect(v.action).toBe('steer')
    if (v.action === 'steer') expect(v.message).toMatch(/same output/i)
  })

  it('edit, test, edit, test: a change in between keeps the count at one', () => {
    const g = new AgentLoopGuard()
    for (let i = 0; i < 12; i++) {
      g.recordNarration(`Fixing case ${i} in the parser and running the tests again.`)
      expect(g.recordBatch([{ name: 'file_edit', args: JSON.stringify({ path: 'parser.py', old_string: `case ${i}`, new_string: `case ${i + 1}` }) }]).action).toBe('ok')
      expect(g.recordResults([{ name: 'file_edit', failed: false, args: { path: 'parser.py' }, output: 'edited' }]).action).toBe('ok')
      expect(g.recordBatch([{ name: 'shell_execute', args: JSON.stringify({ command: 'python3 -m pytest -q' }) }]).action).toBe('ok')
      expect(g.recordResults([{ name: 'shell_execute', failed: false, args: { command: 'python3 -m pytest -q' }, output: '22 passed, 1 failed in 0.41s' }]).action).toBe('ok')
    }
  })

  it('the same command whose output moves on is work, not a loop (polling a build)', () => {
    const g = new AgentLoopGuard()
    for (let i = 0; i < 10; i++) {
      g.recordNarration(`Waiting for the build, check ${i + 1}.`)
      g.recordBatch([{ name: 'shell_execute', args: JSON.stringify({ command: 'sleep 5; tail -n 3 build.log' }) }])
      const v = g.recordResults([{ name: 'shell_execute', failed: false, args: { command: 'sleep 5; tail -n 3 build.log' }, output: `compiling module ${['core', 'net', 'ui', 'db', 'api', 'cli', 'web', 'auth', 'jobs', 'docs'][i]}` }])
      expect(v.action).toBe('ok')
    }
  })

  it('a step of the plan done starts the count over', () => {
    const g = new AgentLoopGuard()
    for (let i = 0; i < 12; i++) {
      if (i % 2 === 0) g.planProgress(i / 2 + 1)
      expect(round(g, i).action).toBe('ok')
    }
  })

  it('reads in between neither count nor hide the loop', () => {
    const g = new AgentLoopGuard()
    const verdicts: string[] = []
    for (let i = 0; i < 30; i++) {
      g.recordBatch([{ name: 'file_read', args: JSON.stringify({ path: 'server.py', offset: i * 40 }) }])
      g.recordResults([{ name: 'file_read', failed: false, args: { path: 'server.py' }, output: `lines ${i * 40}` }])
      const v = round(g, i)
      verdicts.push(v.action)
      if (v.action === 'halt') break
    }
    expect(verdicts[verdicts.length - 1]).toBe('halt')
    expect(verdicts.length).toBe(5)
  })

  it('off means off', () => {
    const g = new AgentLoopGuard({ enabled: false })
    for (let i = 0; i < 20; i++) expect(round(g, i).action).toBe('ok')
  })
})
