// @vitest-environment node
/**
 * A217, issue #498: a file that can be picked can be dropped. The drops
 * themselves run in a browser (e2e/create-file-drop.spec.ts); here the rule
 * which field takes what, and a watch that no new place forgets its mark.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { accepts, typeOfName } from '../file-drop'

describe('which file a field takes', () => {
  const video = 'video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm'
  it('goes by the type, and by the ending where a file manager names none', () => {
    expect(accepts(video, { name: 'a.mp4', type: 'video/mp4' })).toBe(true)
    expect(accepts(video, { name: 'A.MP4', type: '' })).toBe(true)
    expect(accepts('video/mp4', { name: 'a.mp4', type: '' })).toBe(true)
    expect(accepts('image/*', { name: 'a.heic', type: '' })).toBe(true)
    expect(accepts('', { name: 'anything.bin', type: '' })).toBe(true)
  })
  it('and turns down the rest', () => {
    expect(accepts(video, { name: 'a.png', type: 'image/png' })).toBe(false)
    expect(accepts('image/*', { name: 'a.mp4', type: '' })).toBe(false)
    expect(accepts('image/*', { name: 'no ending', type: '' })).toBe(false)
  })
  it('a file read by the app gets its type from its name', () => {
    expect(typeOfName('/x/My Clip.MOV')).toBe('video/quicktime')
    expect(typeOfName('notes')).toBe('')
  })
})

it('every file field for pictures or videos stands in a place that takes a drop', () => {
  const root = join(__dirname, '../../components')
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return n === '__tests__' ? [] : files(p)
    return n.endsWith('.tsx') ? [p] : []
  })
  // Their fields hang in a place around them: the stage (Stage.tsx,
  // FitStage.tsx) and the prompt window (Composer.tsx).
  const inAStage = ['create/experimental/BatchStrip.tsx', 'create/experimental/SceneControls.tsx']
  const missing = files(root).filter((f) => {
    const src = readFileSync(f, 'utf8')
    const field = /type="file"/.test(src) && /image\/|video\/|SCENE_VIDEO_ACCEPT|accept=\{accept\}/.test(src)
    return field && !/data-file-drop|onDrop=/.test(src) && !inAStage.includes(relative(root, f))
  })
  expect(missing).toEqual([])
})
