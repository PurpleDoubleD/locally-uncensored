/**
 * 3.1.7 (lib/agent-reach-live.ts): wer einen Lauf aus dem Ordner laesst, und
 * welche Karte ein Aufruf dann bekommt. Rust ist hier eine Attrappe, die
 * merkt, was gefragt wurde.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const backend = vi.hoisted(() => ({ backendCall: vi.fn() }))
const where = vi.hoisted(() => ({ tauri: true, mobile: false }))
const caps = vi.hoisted(() => ({ turn: undefined as Record<string, string> | undefined }))
const box = vi.hoisted(() => ({ mode: 'off' as 'off' | 'workspace' }))

vi.mock('../../api/backend', () => ({ backendCall: backend.backendCall }))
vi.mock('../../api/in-tauri', () => ({ isTauri: () => where.tauri }))
vi.mock('../device-kind', () => ({ isMobile: () => where.mobile }))
vi.mock('../remote-turn-caps', () => ({ turnCaps: () => caps.turn }))
vi.mock('../agent-core/shell-sandbox', () => ({
  readShellSandbox: async () => ({ mode: box.mode, blockNetwork: false, support: 'seatbelt', note: null }),
}))

import {
  secretRefusalFor,
  allowReachForChat,
  forgetReachForTests,
  noteSandboxStatus,
  reachCardFor,
  reachModeFor,
} from '../agent-reach-live'
import type { AgentRunContext } from '../../api/agent-context'

const ROOT = '/Users/t/project'
const run = {
  chatId: 'chat-1',
  conversationId: 'conv-1',
  workspace: { kind: 'folder', path: ROOT, extraPaths: ['/Users/t/other'] },
} as unknown as AgentRunContext

/** Rust: alles unter den Ordnern ist innen, ~/.ssh ist geheim, /usr ist System. */
function rust(grant = true) {
  backend.backendCall.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === 'fs_agent_reach') return grant && args.on === true
    if (cmd === 'fs_reach_info') {
      const p = String(args.path)
      const roots = (args.roots as string[]) ?? []
      const abs = p.startsWith('/') ? p : `${String(args.cwd ?? ROOT)}/${p}`
      return {
        inside: roots.some((r) => abs === r || abs.startsWith(r + '/')),
        secret: abs.includes('/.ssh') || /AppData[\\/]+Local[\\/]+Google[\\/]+Chrome/i.test(abs) ? 'a key or browser folder' : null,
        system: abs.startsWith('/usr'),
        exists: abs.endsWith('exists.txt'),
      }
    }
    throw new Error(`unexpected ${cmd}`)
  })
}

beforeEach(() => {
  forgetReachForTests()
  backend.backendCall.mockReset()
  where.tauri = true
  where.mobile = false
  caps.turn = undefined
  box.mode = 'off'
  rust()
})

const ASK = { codexMode: null, categoryLevel: 'confirm' as const }
const AUTO = { codexMode: null, categoryLevel: 'auto' as const }
const BYPASS = { codexMode: null, categoryLevel: 'confirm' as const, agentBypass: true }

describe('wo ein Lauf arbeitet', () => {
  it('am ganzen Rechner, wenn Rust zustimmt und die Sandbox aus ist', async () => {
    expect(await reachModeFor(run)).toBe('computer')
    expect(backend.backendCall).toHaveBeenCalledWith('fs_agent_reach', { chatId: 'chat-1', on: true })
  })

  it('im Ordner, wenn die Sandbox an ist, und Rust erfaehrt das', async () => {
    box.mode = 'workspace'
    expect(await reachModeFor(run)).toBe('folder')
    expect(backend.backendCall).not.toHaveBeenCalledWith('fs_agent_reach', expect.objectContaining({ on: true }))
  })

  it('ein Wechsel in den Einstellungen gilt sofort', async () => {
    expect(await reachModeFor(run)).toBe('computer')
    noteSandboxStatus({ mode: 'workspace', blockNetwork: false, support: 'seatbelt', note: null })
    expect(await reachModeFor(run)).toBe('folder')
    expect(backend.backendCall).toHaveBeenLastCalledWith('fs_agent_reach', { chatId: 'chat-1', on: false })
  })

  it('im Ordner bei einem Zug vom Handy oder einem Waechter', async () => {
    caps.turn = { terminal: 'confirm' }
    expect(await reachModeFor(run)).toBe('folder')
  })

  it('im Ordner auf dem Telefon und im Browser', async () => {
    where.mobile = true
    expect(await reachModeFor(run)).toBe('folder')
    where.mobile = false
    where.tauri = false
    expect(await reachModeFor(run)).toBe('folder')
  })

  it('im Ordner, wenn Rust nein sagt oder nicht antwortet', async () => {
    rust(false)
    expect(await reachModeFor(run)).toBe('folder')
    forgetReachForTests()
    backend.backendCall.mockRejectedValue(new Error('no rust'))
    expect(await reachModeFor(run)).toBe('folder')
  })
})

describe('die Karte vor einem Aufruf', () => {
  it('Ask: Lesen ausserhalb fragt, innen und in dazugenommenen Ordnern nicht', async () => {
    expect(await reachCardFor('file_read', { path: '/Users/t/Desktop/a.txt' }, run, ASK)).toEqual({ outside: ['/Users/t/Desktop/a.txt'], risks: [] })
    expect(await reachCardFor('file_read', { path: 'src/a.ts' }, run, ASK)).toBeNull()
    expect(await reachCardFor('file_read', { path: '/Users/t/other/b.txt' }, run, ASK)).toBeNull()
  })

  it('Ask: python im Testordner draussen fragt', async () => {
    const card = await reachCardFor('shell_execute', { command: 'python3 /Users/t/Desktop/lu-test/hello.py' }, run, ASK)
    expect(card?.outside).toEqual(['/Users/t/Desktop/lu-test/hello.py'])
  })

  it('Auto: harmloses draussen ohne Karte, Loeschen und Systemordner mit', async () => {
    expect(await reachCardFor('shell_execute', { command: 'python3 /Users/t/Desktop/lu-test/hello.py' }, run, AUTO)).toBeNull()
    expect((await reachCardFor('shell_execute', { command: 'rm -rf /Users/t/Desktop/old' }, run, AUTO))?.risks).toContain('outside-change')
    expect((await reachCardFor('file_write', { path: '/usr/local/x.conf', content: '' }, run, AUTO))?.risks).toContain('system')
    expect((await reachCardFor('file_write', { path: '/Users/t/Desktop/exists.txt', content: '' }, run, AUTO))?.risks).toContain('outside-change')
    expect(await reachCardFor('file_write', { path: '/Users/t/Desktop/new.txt', content: '' }, run, AUTO)).toBeNull()
  })

  it('Bypass: keine Karte, auch nicht vor Riskantem', async () => {
    expect(await reachCardFor('shell_execute', { command: 'sudo rm -rf /Users/t/Desktop/old' }, run, BYPASS)).toBeNull()
    expect(await reachCardFor('shell_execute', { command: 'rm x' }, run, { codexMode: 'bypass', categoryLevel: 'confirm' })).toBeNull()
  })

  it('Sandbox an: keine Karte, der Ordner gilt wie frueher (das Werkzeug lehnt ab)', async () => {
    box.mode = 'workspace'
    expect(await reachCardFor('file_read', { path: '/Users/t/Desktop/a.txt' }, run, ASK)).toBeNull()
  })

  it('geheime Orte: keine Karte, die man bejahen koennte', async () => {
    expect(await reachCardFor('file_read', { path: '/Users/t/.ssh/id_ed25519' }, run, ASK)).toBeNull()
    expect(await reachCardFor('shell_execute', { command: 'cat ~/.ssh/id_ed25519' }, run, BYPASS)).toBeNull()
  })

  it('"fuer diesen Chat erlauben" nimmt die Karte fuer draussen, nicht die fuer System und Rechte', async () => {
    allowReachForChat('conv-1')
    expect(await reachCardFor('file_read', { path: '/Users/t/Desktop/a.txt' }, run, ASK)).toBeNull()
    expect((await reachCardFor('shell_execute', { command: 'sudo ls /Users/t/Desktop' }, run, ASK))?.risks).toContain('elevation')
  })

  it('die strengere Stufe zaehlt: ein Auto des Chats vom Handy macht draussen nicht auf', async () => {
    const card = await reachCardFor('file_read', { path: '/Users/t/Desktop/a.txt' }, run, { codexMode: null, categoryLevel: 'auto', globalLevel: 'confirm' })
    expect(card).not.toBeNull()
  })
})

describe('3.1.7 Nachtrag: ein geheimer Ort bekommt keine Karte, sondern gleich die Ablehnung', () => {
  it('ein Befehl auf ~/.ssh: klarer Satz statt Karte, in Ask wie in Bypass', async () => {
    const why = await secretRefusalFor('shell_execute', { command: 'cat ~/.ssh/id_ed25519' }, run)
    expect(why).toMatch(/Refused/)
    expect(await reachCardFor('shell_execute', { command: 'cat ~/.ssh/id_ed25519' }, run, ASK)).toBeNull()
  })

  it('Windows-Schreibweisen: ein Browser-Profil unter AppData ist zu, Temp und Python nicht', async () => {
    expect(await secretRefusalFor('shell_execute', { command: 'type C:\\Users\\t\\AppData\\Local\\Google\\Chrome\\User` Data\\Default\\Cookies' }, run)).toMatch(/Refused/)
    expect(await secretRefusalFor('file_read', { path: 'C:/Users/t/AppData/Local/Google/Chrome/User Data/Default/Login Data' }, run)).toMatch(/Refused/)
    expect(await secretRefusalFor('shell_execute', { command: 'python C:\\Users\\t\\AppData\\Local\\Temp\\x.py' }, run)).toBeNull()
    expect(await secretRefusalFor('shell_execute', { command: 'C:\\Users\\t\\AppData\\Local\\Programs\\Python\\Python313\\python.exe -V' }, run)).toBeNull()
  })

  it('die feste Liste in secret-paths.ts gilt auch im Ordner und ohne Rust', async () => {
    box.mode = 'workspace'
    expect(await secretRefusalFor('file_read', { path: '~/.aws/credentials' }, run)).toMatch(/AWS/)
    expect(await secretRefusalFor('shell_execute', { command: 'ls ~/Desktop' }, run)).toBeNull()
  })
})
