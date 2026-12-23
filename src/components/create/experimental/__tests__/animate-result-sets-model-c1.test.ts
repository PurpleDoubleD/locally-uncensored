/**
 * C1 nachbessert (review-create.md, Punkt 8): "Animate this image" on a
 * finished result (animateResult in CreateExperimental.tsx) set the intent
 * and adopted the source, but left cloudVideoModel untouched. The ModelChip
 * reads cloudVideoModel, so it kept showing whatever model was picked for
 * the PREVIOUS intent, even though modelForOp('video','animate', picked)
 * silently coerces onto a real i2v model at submit time (see
 * src/stores/__tests__/cloudCatalogStore.test.ts, "animate with a t2v-only
 * pick -> first i2v-capable clip model"). Web parity: createStore's
 * animateFrom (lu-300-web) does the equivalent set.
 *
 * CreateExperimental.tsx pulls in useCreate/useCloudCreate/useCloudSession
 * and a dozen api/discover modules through CreateContext, so a full render
 * of the real component tree is not the smallest unit here (the same
 * tradeoff die-fehlerleiste-ist-lesbar.test.tsx already made for
 * useCreate.ts). This reads the actual animateResult source instead, the
 * same way that file's last test reads useCreate.ts's training-error branch.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/animate-result-sets-model-c1.test.ts
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const src = readFileSync(resolve(__dirname, '..', 'CreateExperimental.tsx'), 'utf8')

function body(fnStart: string): string {
  const i = src.indexOf(fnStart)
  expect(i, `could not find "${fnStart}" in CreateExperimental.tsx`).toBeGreaterThan(-1)
  const rest = src.slice(i)
  return rest.slice(0, rest.indexOf('\n  }, ['))
}

describe('animateResult leaves the video pick to the chip and the run (C1, 22.12.2026)', () => {
  // C1 set the pick to modelForOp's answer here. That swapped a Video pick
  // without an image to video endpoint for the standard Animate model unseen,
  // the switch David saw booked on 22.12.2026. The chip and the run now take
  // the pick's twin of its family (modelForOp, videoTwin), and a pick without
  // one holds the Create button with a line (videoPickOffLane).
  it('no longer imports modelForOp', () => {
    expect(src).not.toMatch(/import\s*\{[^}]*modelForOp[^}]*\}\s*from\s*'\.\.\/\.\.\/\.\.\/stores\/cloudCatalogStore'/)
  })

  it('opens Animate and adopts the result without touching the cloud video pick', () => {
    const fn = body('const animateResult = useCallback(async (item: GalleryItem) => {')
    const setIntentAt = fn.indexOf("setIntent('animate')")
    const setSourceAt = fn.indexOf('setSource(await adoptResult(item))')
    expect(setIntentAt).toBeGreaterThan(-1)
    expect(setSourceAt).toBeGreaterThan(setIntentAt)
    expect(fn).not.toContain('setCloudVideoModel')
  })

  it('editResultWithMask (the sibling action for "edit") does NOT need the same call: edit has no per-op model chip coercion', () => {
    // Regression guard for the test itself: editResultWithMask must exist and
    // must NOT contain setCloudVideoModel, so the assertions above are
    // actually specific to animateResult and not accidentally true of any
    // function in the file.
    const fn = body('const editResultWithMask = useCallback(async (item: GalleryItem) => {')
    expect(fn).not.toContain('setCloudVideoModel')
  })
})
