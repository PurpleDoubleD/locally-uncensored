// A run that belongs to another tab of Create.
//
// Create runs one thing at a time, and every tab used to draw that one run:
// on 29.11.2026 a character training (Character tab, hours) stood with its
// progress and a Cancel in Image, Cutout, Enhance, Video, Scene, Music, Sound,
// Extend and 3D, and that Cancel ended the training. A run now belongs to the
// tab it was started in (createStore `runIntent`); another tab shows one plain
// line about it and no button that could end it.

import type { CreateIntent } from '../stores/createStore'
import { INTENTS } from '../components/create/experimental/intents'

interface RunState {
  isGenerating: boolean
  runIntent: CreateIntent | null
  intent: () => CreateIntent
}

/** The tab of a run that is going in another tab, or null. */
export function foreignRun(s: RunState): CreateIntent | null {
  if (!s.isGenerating || s.runIntent === null) return null
  return s.runIntent === s.intent() ? null : s.runIntent
}

/** The one line another tab shows: "Character is running. Its progress and
 *  Cancel are in that tab." */
export function foreignRunLine(tab: CreateIntent): string {
  const short = INTENTS.find((m) => m.id === tab)?.short ?? 'Another tab'
  return `${short} is running. Its progress and Cancel are in that tab.`
}
