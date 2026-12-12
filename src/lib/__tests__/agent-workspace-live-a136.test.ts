/**
 * A136 Punkt 8: welche Wurzel ein Werkzeugpfad bekommt, und wann ein Ort
 * "anders" ist. Windows-Pfade zuerst, weil David dort sitzt.
 *
 * Lauf: npx vitest run src/lib/__tests__/agent-workspace-live-a136.test.ts
 */
import { describe, expect, it } from 'vitest'
import { rootForPath, workspaceKey, workspaceChangeNote } from '../agent-workspace-live'

const WS = { kind: 'folder' as const, path: 'D:\\code\\neu', extraPaths: ['D:\\code\\repo-b', '/home/me/repo-c'] }

describe('rootForPath', () => {
  it('ein absoluter Pfad im Extra-Repo bekommt dieses Repo, egal wie geschrieben', () => {
    expect(rootForPath(WS, 'D:\\code\\repo-b\\src\\api.ts')).toBe('D:\\code\\repo-b')
    expect(rootForPath(WS, 'd:/CODE/Repo-B/src/api.ts')).toBe('D:\\code\\repo-b')
    expect(rootForPath(WS, 'D:\\code\\repo-b')).toBe('D:\\code\\repo-b')
    expect(rootForPath(WS, '/home/me/repo-c/x')).toBe('/home/me/repo-c')
  })
  it('alles andere bleibt am Hauptordner', () => {
    expect(rootForPath(WS, 'src/app.ts')).toBe('D:\\code\\neu')
    expect(rootForPath(WS, '.')).toBe('D:\\code\\neu')
    expect(rootForPath(WS, undefined)).toBe('D:\\code\\neu')
    expect(rootForPath(WS, 'D:\\code\\neu\\a.ts')).toBe('D:\\code\\neu')
    // Grenze an einem Bestandteil: repo-bx ist nicht repo-b.
    expect(rootForPath(WS, 'D:\\code\\repo-bx\\a.ts')).toBe('D:\\code\\neu')
    // Auf dem Mac ist Gross-/Kleinschreibung kein Freibrief.
    expect(rootForPath(WS, '/home/me/Repo-C/x')).toBe('D:\\code\\neu')
  })
  it('Sandbox: keine Wurzel, Rust nimmt die des Chats', () => {
    expect(rootForPath(null, 'D:\\code\\repo-b\\x')).toBeUndefined()
    expect(rootForPath({ kind: 'sandbox' }, 'x')).toBeUndefined()
  })
})

describe('workspaceKey', () => {
  it('gleicher Ort, andere Schreibweise: gleicher Schluessel', () => {
    expect(workspaceKey({ kind: 'folder', path: 'D:\\code\\neu\\' })).toBe(workspaceKey({ kind: 'folder', path: 'd:/CODE/neu' }))
  })
  it('ein hinzugefuegtes Repo ist ein Wechsel', () => {
    expect(workspaceKey(WS)).not.toBe(workspaceKey({ kind: 'folder', path: WS.path }))
  })
  it('Sandbox und kein Ordner sind dasselbe', () => {
    expect(workspaceKey(null)).toBe(workspaceKey({ kind: 'sandbox' }))
  })
})

describe('workspaceChangeNote', () => {
  it('nennt Ordner und Extras, und dass alte Listen veraltet sein koennen', () => {
    const n = workspaceChangeNote(WS)
    expect(n).toContain('D:\\code\\neu')
    expect(n).toContain('D:\\code\\repo-b')
    expect(n).toContain('Look again')
    expect(n).toContain('go on with what the user asked')
    expect(workspaceChangeNote(null)).toContain('go on with what the user asked')
  })
})
