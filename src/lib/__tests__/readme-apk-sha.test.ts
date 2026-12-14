/**
 * The APK checksum in README.md is read from GitHub, never typed.
 *
 * 3.1.6 linked its own APK but printed the SHA-256 of the 3.1.5 one, because
 * the value was copied by hand. scripts/readme-apk-sha.mjs now writes links
 * and checksum together from the digest GitHub keeps for the release file.
 * This file holds the README in the shape the script can work with, and the
 * script's rewrite to what it promises. The comparison with GitHub itself
 * needs the network and runs at the release (`readme-apk-sha.mjs check`).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { readApkLines, setApk, shapeProblems } from '../../../scripts/readme-apk-sha.mjs'

const README = readFileSync(path.resolve(__dirname, '../../../README.md'), 'utf8')
const SHA_A = 'a'.repeat(64)

describe('README APK lines', () => {
  it('carry two checksum marks with one SHA-256 and link one APK version', () => {
    expect(shapeProblems(README)).toEqual([])
  })

  it('never print the 3.1.5 checksum next to a later APK again', () => {
    const { sums, versions } = readApkLines(README)
    if (versions[0] !== '3.1.5') {
      expect(sums).not.toContain('46e78c38677007f088574b4e998eb2e313bd53eb1bf1f8c55521c1aec1bafdfb')
    }
  })
})

describe('setApk', () => {
  const next = setApk(README, '9.9.9', SHA_A)

  it('moves every APK link, the release link and both checksums', () => {
    const { sums, versions } = readApkLines(next)
    expect(versions).toEqual(['9.9.9'])
    expect(sums).toEqual([SHA_A, SHA_A])
    expect(next).toContain('releases/download/v9.9.9/LU-9.9.9-Android.apk')
    expect(next).toContain('[9.9.9 release](https://github.com/PurpleDoubleD/locally-uncensored/releases/tag/v9.9.9)')
    expect(next).toContain('The current APK comes from the 9.9.9 release.')
  })

  it('leaves the desktop download rows alone', () => {
    const desktop = (s: string) => s.split('\n').filter((l) => /x64-setup\.exe|\.AppImage|aarch64\.dmg/.test(l))
    expect(desktop(next)).toEqual(desktop(README))
  })

  it('refuses a value that is no SHA-256 and a version that is no version', () => {
    expect(() => setApk(README, '9.9.9', 'abc')).toThrow()
    expect(() => setApk(README, 'latest', SHA_A)).toThrow()
  })
})
