#!/usr/bin/env node
// The runtime in a built AppImage is the pinned one, byte for byte.
//
//   node scripts/check-appimage-runtime.mjs <AppImage> <pinned runtime>
//
// An AppImage is the runtime (an ELF program) followed by a squashfs image.
// appimagetool writes into four sections of the runtime that exist for it
// (digest, update information, signature, signing key), so these four are left
// out of the comparison. Every other byte has to be the same, and the squashfs
// has to start right behind it. Only reads, runs nothing.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const WRITTEN_BY_APPIMAGETOOL = ['.digest_md5', '.upd_info', '.sha256_sig', '.sig_key']

/** Offset and size of the sections appimagetool writes to, from the ELF section table. */
export function writableRanges(elf) {
  if (elf.readUInt32BE(0) !== 0x7f454c46 || elf[4] !== 2 || elf[5] !== 1) {
    throw new Error('the pinned runtime is not a 64 bit little endian ELF file')
  }
  const table = Number(elf.readBigUInt64LE(40))
  const entry = elf.readUInt16LE(58)
  const count = elf.readUInt16LE(60)
  const header = (i) => table + i * entry
  const names = Number(elf.readBigUInt64LE(header(elf.readUInt16LE(62)) + 24))
  const ranges = []
  for (let i = 0; i < count; i++) {
    const start = names + elf.readUInt32LE(header(i))
    const name = elf.toString('latin1', start, elf.indexOf(0, start))
    if (!WRITTEN_BY_APPIMAGETOOL.includes(name)) continue
    ranges.push({
      name,
      offset: Number(elf.readBigUInt64LE(header(i) + 24)),
      size: Number(elf.readBigUInt64LE(header(i) + 32)),
    })
  }
  return ranges
}

/** Null when the runtime is the pinned one, otherwise what is wrong. */
export function runtimeProblem(appImage, pinned) {
  const ranges = writableRanges(pinned)
  const missing = WRITTEN_BY_APPIMAGETOOL.filter((n) => !ranges.some((r) => r.name === n))
  if (missing.length) return `the pinned runtime has no section ${missing.join(', ')}`
  if (appImage.length < pinned.length + 4) return 'the AppImage is shorter than the pinned runtime'
  const a = Buffer.from(appImage.subarray(0, pinned.length))
  const b = Buffer.from(pinned)
  for (const { offset, size } of ranges) {
    a.fill(0, offset, offset + size)
    b.fill(0, offset, offset + size)
  }
  if (!a.equals(b)) {
    let at = 0
    while (a[at] === b[at]) at++
    return `the runtime differs from the pinned one, first at byte ${at}`
  }
  if (appImage.toString('latin1', pinned.length, pinned.length + 4) !== 'hsqs') {
    return `no squashfs right behind the runtime (byte ${pinned.length})`
  }
  return null
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [appImage, pinned] = process.argv.slice(2)
  if (!appImage || !pinned) {
    console.error('usage: check-appimage-runtime.mjs <AppImage> <pinned runtime>')
    process.exit(2)
  }
  const problem = runtimeProblem(readFileSync(appImage), readFileSync(pinned))
  if (problem) {
    console.error(`FAIL: ${appImage}: ${problem}`)
    process.exit(1)
  }
  console.log(`OK: the runtime in ${appImage} is the pinned one`)
}
