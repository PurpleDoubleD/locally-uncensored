#!/usr/bin/env node
// The APK lines of README.md: which release they link and the SHA-256 they
// print. The checksum is never typed by hand. It comes from the digest GitHub
// keeps for the release file, so the README cannot carry the value of an
// older APK again (3.1.6 printed the one of 3.1.5).
//
//   node scripts/readme-apk-sha.mjs check            README against GitHub (needs gh)
//   node scripts/readme-apk-sha.mjs write 3.1.8      links and checksum to 3.1.8 (needs gh)
//   node scripts/readme-apk-sha.mjs write 3.1.8 --file LU-3.1.8-Android.apk
//                                                    also compares with the local file
//
// The two checksum places sit between <!-- apk-sha256 --> marks: the Android
// row of the Download table and the Mobile app section.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const REPO = 'PurpleDoubleD/locally-uncensored'
const SLOT = /<!-- apk-sha256 -->`([^`]*)`<!-- \/apk-sha256 -->/g
const APK_NAME = /LU-(\d+\.\d+\.\d+)-Android\.apk/g

export function apkName(version) {
  return `LU-${version}-Android.apk`
}

/** What the README says: the checksums in the marks and the APK versions it links. */
export function readApkLines(readme) {
  const sums = [...readme.matchAll(SLOT)].map((m) => m[1])
  const versions = [...new Set([...readme.matchAll(APK_NAME)].map((m) => m[1]))]
  return { sums, versions }
}

/** Problems with the README alone, without the network. Empty when it holds. */
export function shapeProblems(readme) {
  const { sums, versions } = readApkLines(readme)
  const out = []
  if (sums.length !== 2) out.push(`expected 2 apk-sha256 marks, found ${sums.length}`)
  if (new Set(sums).size > 1) out.push('the two apk-sha256 values differ')
  for (const s of sums) if (!/^[0-9a-f]{64}$/.test(s)) out.push(`not a SHA-256: "${s}"`)
  if (versions.length !== 1) out.push(`the README links APKs of more than one version: ${versions.join(', ')}`)
  return out
}

/** The README moved to one APK version and its checksum. */
export function setApk(readme, version, sha) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a version: ${version}`)
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error(`not a SHA-256: ${sha}`)
  const { versions } = readApkLines(readme)
  if (versions.length !== 1) throw new Error(`the README links APKs of ${versions.length} versions`)
  const old = versions[0]
  const esc = old.replace(/\./g, '\\.')
  // Only the APK lines move. The desktop rows follow with the site commit
  // once the installers are on the release.
  const next = readme
    .replace(new RegExp(`LU-${esc}-Android\\.apk`, 'g'), apkName(version))
    .replace(new RegExp(`releases/download/v${esc}/${apkName(version).replace(/\./g, '\\.')}`, 'g'), `releases/download/v${version}/${apkName(version)}`)
    .replace(new RegExp(`\\[${esc} release\\]\\(https://github\\.com/${REPO}/releases/tag/v${esc}\\)`, 'g'), `[${version} release](https://github.com/${REPO}/releases/tag/v${version})`)
    .replace(new RegExp(`The current APK comes from the ${esc} release\\.`, 'g'), `The current APK comes from the ${version} release.`)
    .replace(SLOT, `<!-- apk-sha256 -->\`${sha}\`<!-- /apk-sha256 -->`)
  const problems = shapeProblems(next)
  if (problems.length) throw new Error(problems.join('; '))
  return next
}

function githubDigest(version) {
  const name = apkName(version)
  const out = execFileSync('gh', ['api', `repos/${REPO}/releases/tags/v${version}`, '--jq', `.assets[] | select(.name == "${name}") | .digest`], { encoding: 'utf8' }).trim()
  const m = /^sha256:([0-9a-f]{64})$/.exec(out)
  if (!m) throw new Error(`no SHA-256 digest for ${name} on v${version} (got "${out}")`)
  return m[1]
}

function fileSha(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function main(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const readmePath = path.join(root, 'README.md')
  const readme = readFileSync(readmePath, 'utf8')
  const [cmd, version] = argv
  if (cmd === 'check') {
    const problems = shapeProblems(readme)
    if (problems.length) {
      console.error(`README APK lines: ${problems.join('; ')}`)
      return 1
    }
    const { sums, versions } = readApkLines(readme)
    const want = githubDigest(versions[0])
    if (sums[0] !== want) {
      console.error(`README APK checksum ${sums[0]} is not the one of ${apkName(versions[0])} on GitHub (${want})`)
      return 1
    }
    console.log(`README APK lines hold: ${apkName(versions[0])} ${want}`)
    return 0
  }
  if (cmd === 'write' && version) {
    const want = githubDigest(version)
    const i = argv.indexOf('--file')
    if (i !== -1) {
      const local = fileSha(argv[i + 1])
      if (local !== want) {
        console.error(`the local file (${local}) is not the uploaded ${apkName(version)} (${want})`)
        return 1
      }
    }
    writeFileSync(readmePath, setApk(readme, version, want))
    console.log(`README now names ${apkName(version)} with ${want}. Check with: git diff README.md`)
    return 0
  }
  console.error('usage: readme-apk-sha.mjs check | write <version> [--file <apk>]')
  return 2
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(main(process.argv.slice(2)))
}
