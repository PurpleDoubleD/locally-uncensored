/**
 * GitHub #286, #394, #413: the AppImage came without an H.264 decoder, so the
 * window could not play a single MP4 that ComfyUI wrote. It gets the plugins
 * that lie on the build machine, so the release has to put them there before
 * the build and look for them in the AppImage after it.
 *
 * Run: npx vitest run src/lib/__tests__/the-appimage-plays-mp4-clips.test.ts
 */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const SCRIPT = 'scripts/appimage-video-plugins.sh'

/** The AppImage after the build, as `check` looks at it. */
function check(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'lu-appdir-'))
  try {
    mkdirSync(join(dir, 'usr/lib/gstreamer-1.0'), { recursive: true })
    for (const f of files) writeFileSync(join(dir, 'usr/lib', f), '')
    return execFileSync('bash', [join(root, SCRIPT), 'check', dir], { encoding: 'utf8', stdio: 'pipe' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const ALL = ['gstreamer-1.0/libgstlibav.so', 'gstreamer-1.0/libgstvideoparsersbad.so', 'gstreamer-1.0/libgstsubenc.so', 'libavcodec.so.58']

describe('the AppImage plays MP4 clips', () => {
  it('the release installs the decoder before both builds and checks the AppImage after them', () => {
    const yml = read('.github/workflows/release.yml')
    const at = (text: string) => { const i = yml.indexOf(text); expect(i, text).toBeGreaterThan(0); return i }
    const install = at(`run: bash ${SCRIPT} install`)
    const dryBuild = at('- name: "Dry run: build the installers (no release, no upload)"')
    const build = at('- name: Build and release Tauri app')
    const checked = at(`run: bash ${SCRIPT} check src-tauri/target/release/bundle/appimage/*.AppDir`)
    expect(install).toBeLessThan(dryBuild)
    expect(dryBuild).toBeLessThan(build)
    expect(build).toBeLessThan(checked)
  })

  it('an AppImage with the decoder passes', () => {
    expect(check(ALL)).toContain('ok')
  })

  it.each(ALL)('without %s it fails, which is how 3.1.9 went out', (missing) => {
    expect(() => check(ALL.filter((f) => f !== missing))).toThrow(/does not play MP4 clips/)
  })

  it('the deb asks for the decoder of the system, webkit2gtk only suggests it', () => {
    const recommends = JSON.parse(read('src-tauri/tauri.conf.json')).bundle.linux.deb.recommends
    expect(recommends).toEqual(expect.arrayContaining(['gstreamer1.0-libav', 'gstreamer1.0-plugins-bad']))
  })

  it('what the AppImage brings is named with its license', () => {
    const notices = read('third-party/LINUX-VIDEO-NOTICES.md')
    const shipped = read(SCRIPT).match(/^from_bad=\((.+)\)$/m)![1].split(' ')
    expect(shipped.length).toBeGreaterThan(0)
    for (const file of [...shipped, ...ALL.map((f) => f.split('/').pop()!), 'libx264.so.163', 'libx265.so.199']) expect(notices, file).toContain(`\`${file}\``)
    expect(notices).toMatch(/GNU GENERAL PUBLIC LICENSE\s+Version 2, June 1991/)
    expect(notices).toMatch(/GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1, February 1999/)
  })
})
