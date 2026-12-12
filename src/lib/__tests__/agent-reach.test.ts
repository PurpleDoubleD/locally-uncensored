/**
 * Der Agent am ganzen Rechner (3.1.7): das Tor und die Stufen.
 *
 * Rust beantwortet hier eine kleine Welt: der Chat-Ordner ist /work/app (und
 * C:\work\app), das Extra-Repo /work/lib, das Home /home/u. Schluessel und
 * Browser sind geheim, /usr, /etc, C:\Windows und Program Files System.
 */
import { describe, expect, it } from 'vitest'
import {
  assessReach, chatAllowanceCovers, commandPaths, commandShape, overwriteTargets, reachAsks, reachCardLine,
  reachPromptLine, reachStage, type PathFacts, type PathJudge,
} from '../agent-reach'

const HOME = '/home/u'
const WIN_HOME = 'C:/Users/u'

function norm(p: string): string {
  let s = p.replace(/\\/g, '/')
  s = s.replace(/^(~|\$\{?HOME\}?|\$env:USERPROFILE|%USERPROFILE%)(?=\/|$)/i, HOME)
  s = s.replace(/^(\$env:APPDATA|%APPDATA%)(?=\/|$)/i, `${WIN_HOME}/AppData/Roaming`)
  if (!/^(\/|[a-z]:\/)/i.test(s)) s = `/work/app/${s}`
  const parts: string[] = []
  for (const seg of s.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg && seg !== '.') parts.push(seg)
  }
  const out = (/^[a-z]:/i.test(parts[0] ?? '') ? '' : '/') + parts.join('/')
  return out.toLowerCase()
}

const EXISTING = new Set(['/home/u/desktop/old.txt'])

const judge: PathJudge = async (p) => {
  const n = norm(p)
  const under = (r: string) => n === r || n.startsWith(`${r}/`)
  const inside = ['/work/app', '/work/lib', 'c:/work/app'].some(under)
  const secret = ['/home/u/.ssh', '/home/u/.aws', '/home/u/library/application support', `${WIN_HOME.toLowerCase()}/appdata`].some(under)
    ? 'a key folder' : null
  const system = ['/usr', '/etc', '/system', '/library', '/applications', 'c:/windows', 'c:/program files', 'c:/program files (x86)', 'c:/programdata'].some(under)
  return { inside, secret, system, exists: EXISTING.has(n) } satisfies PathFacts
}

describe('the stage of a call', () => {
  it('Code tab: the preset decides', () => {
    expect(reachStage({ codexMode: 'bypass', categoryLevel: 'confirm' })).toBe('bypass')
    expect(reachStage({ codexMode: 'ask', categoryLevel: 'auto' })).toBe('ask')
    expect(reachStage({ codexMode: 'plan', categoryLevel: 'auto' })).toBe('ask')
  })
  it('Agent chat: Bypass, else the level the user set (Auto or Ask First)', () => {
    expect(reachStage({ codexMode: null, agentBypass: true, categoryLevel: 'confirm' })).toBe('bypass')
    expect(reachStage({ codexMode: null, categoryLevel: 'auto' })).toBe('auto')
    expect(reachStage({ codexMode: null, categoryLevel: 'confirm' })).toBe('ask')
    expect(reachStage({ codexMode: null, categoryLevel: 'auto', override: 'confirm' })).toBe('ask')
  })
})

describe('paths in a command', () => {
  it('finds home, absolute, drive, UNC, variables and ..; not URLs, temp or quoted patterns', () => {
    expect(commandPaths('python3 ~/Desktop/test/hello.py')).toEqual(['~/Desktop/test/hello.py'])
    expect(commandPaths('python C:\\Users\\u\\Desktop\\x.py')).toEqual(['C:\\Users\\u\\Desktop\\x.py'])
    expect(commandPaths('type C:/Windows/win.ini')).toEqual(['C:/Windows/win.ini'])
    expect(commandPaths('dir \\\\server\\share')).toEqual(['\\\\server\\share'])
    expect(commandPaths('Get-ChildItem $env:USERPROFILE\\Desktop')).toEqual(['$env:USERPROFILE\\Desktop'])
    expect(commandPaths('dir %APPDATA%\\npm')).toEqual(['%APPDATA%\\npm'])
    expect(commandPaths('cat ../../x')).toEqual(['../../x'])
    expect(commandPaths('curl https://example.com/a/b > /dev/null 2>&1')).toEqual([])
    expect(commandPaths('grep -r "/api/v1" src')).toEqual([])
    expect(commandPaths('echo hi > /tmp/x')).toEqual([])
    expect(commandPaths('ls ~/My\\ Folder/x')).toEqual(['~/My Folder/x'])
  })
  it('the overwrite targets of > and not of >> or 2>&1', () => {
    expect(overwriteTargets('echo a > ~/Desktop/a.txt')).toEqual(['~/Desktop/a.txt'])
    expect(overwriteTargets('echo a >> ~/Desktop/a.txt')).toEqual([])
    expect(overwriteTargets('npm test 2>&1 | tail')).toEqual([])
    expect(overwriteTargets('cmd > /dev/null')).toEqual([])
  })
  it('what a command does', () => {
    expect(commandShape('rm -rf ~/old').destructive).toBe(true)
    expect(commandShape('Remove-Item -Recurse C:\\x').destructive).toBe(true)
    expect(commandShape('python3 x.py').changing).toBe(false)
    expect(commandShape('mkdir -p ~/Desktop/new').changing).toBe(true)
    expect(commandShape('mkdir -p ~/Desktop/new').destructive).toBe(false)
    expect(commandShape('sudo apt install x').elevation).toBe(true)
    expect(commandShape('Start-Process powershell -Verb RunAs').elevation).toBe(true)
    expect(commandShape('reg add HKLM\\Software\\X /v Y /d 1').registry).toBe(true)
    expect(commandShape('Set-ItemProperty -Path HKCU:\\Software\\X -Name Y -Value 1').registry).toBe(true)
    expect(commandShape('reg query HKLM\\Software').registry).toBe(false)
    expect(commandShape('ls -la; git status').destructive).toBe(false)
    expect(commandShape('cargo build --release').destructive).toBe(false)
  })
})

describe('the gate, per stage', () => {
  const sh = (command: string, extra: Record<string, unknown> = {}) => assessReach('shell_execute', { command, ...extra }, judge)

  it('inside the folders nothing asks from here, the extra repo included', async () => {
    for (const c of ['ls -la', 'cat /work/app/notes.md', 'cat /work/lib/README.md', 'rm -rf build', 'python3 -m pytest']) {
      const f = await sh(c)
      expect(f.outside, c).toEqual([])
      for (const s of ['ask', 'auto'] as const) expect(reachAsks(s, f, false), `${s} ${c}`).toBeNull()
    }
  })

  it('Ask: outside gets a card, reading too, and "allow for this chat" lifts it', async () => {
    const read = await assessReach('file_read', { path: '~/Desktop/notes.txt' }, judge)
    expect(read.outside).toEqual(['~/Desktop/notes.txt'])
    expect(reachAsks('ask', read, false)).toEqual({ outside: ['~/Desktop/notes.txt'], risks: [] })
    expect(reachAsks('ask', read, true)).toBeNull()
    const run = await sh('python3 ~/Desktop/lu-test/hello.py')
    expect(reachAsks('ask', run, false)?.outside).toEqual(['~/Desktop/lu-test/hello.py'])
  })

  it('Auto: harmless outside runs without a card, risky asks', async () => {
    expect(reachAsks('auto', await sh('python3 ~/Desktop/lu-test/hello.py'), false)).toBeNull()
    expect(reachAsks('auto', await assessReach('file_read', { path: '/home/u/Desktop/a.txt' }, judge), false)).toBeNull()
    expect(reachAsks('auto', await assessReach('file_write', { path: '~/Desktop/new.py', content: 'x' }, judge), false)).toBeNull()
    // overwriting a file that is there
    expect(reachAsks('auto', await assessReach('file_write', { path: '~/Desktop/old.txt', content: 'x' }, judge), false)?.risks).toEqual(['outside-change'])
    expect(reachAsks('auto', await assessReach('file_edit', { path: '~/Desktop/old.txt' }, judge), false)?.risks).toEqual(['outside-change'])
    expect(reachAsks('auto', await sh('rm -rf ~/Desktop/old'), false)?.risks).toEqual(['outside-change'])
    expect(reachAsks('auto', await sh('Remove-Item -Recurse C:\\Users\\u\\Desktop\\old'), false)?.risks).toEqual(['outside-change'])
    expect(reachAsks('auto', await sh('echo x > ~/Desktop/a.txt'), false)?.risks).toEqual(['outside-change'])
    // system and program folders, registry, rights
    expect(reachAsks('auto', await sh('Copy-Item x.dll "C:\\Program Files\\App\\x.dll"'), false)?.risks).toContain('system')
    expect(reachAsks('auto', await sh('sudo rm /usr/local/lib/x.dylib'), false)?.risks).toEqual(expect.arrayContaining(['elevation', 'system']))
    expect(reachAsks('auto', await sh('reg add HKCU\\Software\\X /v Y /d 1'), false)?.risks).toEqual(['registry'])
    expect(reachAsks('auto', await sh('Start-Process cmd -Verb RunAs'), false)?.risks).toEqual(['elevation'])
    // reading a system folder is ordinary
    expect(reachAsks('auto', await sh('type C:\\Windows\\win.ini'), false)).toBeNull()
    expect(reachAsks('auto', await sh('cat /etc/hosts'), false)).toBeNull()
  })

  it('"allow for this chat" covers deleting outside, never system, registry or rights', async () => {
    expect(reachAsks('auto', await sh('rm ~/Desktop/old.txt'), true)).toBeNull()
    expect(reachAsks('auto', await sh('sudo ls'), true)?.risks).toEqual(['elevation'])
    expect(reachAsks('ask', await sh('reg delete HKLM\\Software\\X /f'), true)?.risks).toEqual(['registry'])
    expect(chatAllowanceCovers(['outside-change'])).toBe(true)
    expect(chatAllowanceCovers(['outside-change', 'system'])).toBe(false)
  })

  it('Bypass: no card at all, the folder is no limit', async () => {
    for (const c of ['rm -rf ~/Desktop/old', 'sudo reboot', 'reg add HKLM\\X', 'python3 ~/Desktop/x.py']) {
      expect(reachAsks('bypass', await sh(c), false), c).toBeNull()
    }
    expect(reachAsks('bypass', await assessReach('file_write', { path: 'C:\\Users\\u\\Desktop\\old.txt' }, judge), false)).toBeNull()
  })

  it('secret places stay closed in every stage', async () => {
    for (const [tool, args] of [
      ['file_read', { path: '~/.ssh/id_ed25519' }],
      ['file_list', { path: '/home/u/.aws' }],
      ['shell_execute', { command: 'cat ~/.ssh/config' }],
      ['shell_execute', { command: 'ls ~/Library/Application\\ Support/Google' }],
      ['shell_execute', { command: 'dir %APPDATA%\\Mozilla' }],
      ['code_execute', { code: "open('/home/u/.aws/credentials').read()" }],
    ] as const) {
      const f = await assessReach(tool, args as Record<string, unknown>, judge)
      expect(f.secret, `${tool} ${JSON.stringify(args)}`).not.toBeNull()
      // no card: the tool refuses it
      expect(reachAsks('ask', f, false)).toBeNull()
    }
  })

  it('Windows path forms all count as the same place', async () => {
    for (const p of ['C:\\work\\app\\src\\a.ts', 'C:/work/app/src/a.ts', 'c:\\WORK\\APP\\x']) {
      expect((await assessReach('file_read', { path: p }, judge)).outside, p).toEqual([])
    }
    for (const p of ['C:\\Users\\u\\Desktop\\a.txt', '$env:USERPROFILE\\Desktop\\a.txt', '%USERPROFILE%\\Desktop\\a.txt', '~\\Desktop\\a.txt']) {
      expect((await assessReach('file_read', { path: p }, judge)).outside, p).toEqual([p])
    }
  })

  it('a cwd outside counts, and a script on stdin is read too', async () => {
    expect((await sh('python3 hello.py', { cwd: '~/Desktop/lu-test' })).outside).toEqual(['~/Desktop/lu-test'])
    const f = await sh('python3 -', { stdin: "import shutil\nshutil.rmtree('/home/u/Desktop/old')" })
    expect(f.risks).toEqual(['outside-change'])
  })

  it('a judge that fails counts as outside, never as inside', async () => {
    const broken: PathJudge = async () => { throw new Error('backend gone') }
    const f = await assessReach('file_read', { path: '/x/y' }, broken)
    expect(f.outside).toEqual(['/x/y'])
    expect(reachAsks('ask', f, false)).not.toBeNull()
  })

  it('tools without paths are left alone', async () => {
    expect(await assessReach('web_fetch', { url: 'https://example.com/' }, judge)).toEqual({ outside: [], secret: null, risks: [] })
    expect(await assessReach('shell_execute', { task: 'list' }, judge)).toEqual({ outside: [], secret: null, risks: [] })
  })
})

describe('what the user and the model read', () => {
  it('the card line names the risk and the place', () => {
    expect(reachCardLine({ outside: ['~/Desktop/a.txt'], risks: ['outside-change'] }))
      .toBe("This deletes or overwrites something outside the chat's folders. Outside the chat's folders: ~/Desktop/a.txt")
  })
  it('the prompt tells the model the truth for each mode', () => {
    const computer = reachPromptLine('computer', 'ask')
    expect(computer).toMatch(/anywhere on this computer/)
    expect(computer).toMatch(/python, pip, node and git run normally/)
    expect(computer).not.toMatch(/escapes your workspace and fails/)
    expect(reachPromptLine('computer', 'bypass')).toMatch(/Bypass is on/)
    expect(reachPromptLine('folder', 'ask')).toMatch(/refused/)
    expect(reachPromptLine('computer', 'ask', true).length).toBeLessThan(computer.length)
  })
})
