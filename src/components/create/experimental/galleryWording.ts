// What the result view and the gallery strip say about a local file, per
// host. The sentences were written for ComfyUI and Windows ("as soon as
// ComfyUI is running", "Recycle Bin") and stood like that on a Mac too, where
// there is no ComfyUI and no Recycle Bin (persona walk, 09.10.2026). `mac` is
// isMlxImageHost(); with it false every string is the one Windows and Linux
// always had.

import type { DeleteFate } from '../../../lib/gallery-trash'
import type { GalleryItem } from '../../../stores/createStore'

type Reason = GalleryItem['unavailableReason']

/** The line over a result whose file cannot be shown. `unplayable` (#394):
 *  the file was read and this window cannot play it, a missing codec, not a
 *  missing file. */
export function unavailableLine(reason: Reason, mac: boolean): string {
  if (mac) {
    if (reason === 'gone') return 'This file is no longer on this Mac.'
    if (reason === 'unplayable') return 'This file is on this Mac, but this window cannot play it.'
    return 'This render is on this Mac, but its file could not be read just now.'
  }
  if (reason === 'gone') return 'This file is no longer in the ComfyUI output folder.'
  if (reason === 'unplayable') return 'This file is in the ComfyUI output folder, but this window cannot play it.'
  if (reason === 'unread') return 'ComfyUI is running, but it did not hand over this file just now.'
  return 'This render lives on the local engine, which isn\'t reachable right now. It shows up again as soon as ComfyUI is running.'
}

/** The same state as a tooltip on a gallery tile. */
export function unavailableTitle(reason: Reason, mac: boolean): string {
  if (mac) {
    if (reason === 'gone') return 'No longer on this Mac'
    if (reason === 'unplayable') return 'On this Mac, but this window cannot play it'
    return 'Local render, but its file could not be read'
  }
  if (reason === 'gone') return 'No longer in the ComfyUI output folder'
  if (reason === 'unplayable') return 'In the ComfyUI output folder, but this window cannot play it'
  if (reason === 'unread') return 'ComfyUI did not hand over this file'
  return "Local render, but the local engine isn't reachable"
}

/**
 * The words of Delete, after what it really does (lib/gallery-trash.ts,
 * deleteFate). A local file goes to the Recycle Bin on Windows and to the
 * Trash on a Mac, each called by its own name. A cloud result only leaves
 * this gallery: the copy in the cloud account is not deleted.
 */
export function deleteTitle(mac: boolean, fate: DeleteFate): string {
  if (fate === 'cloud') return 'Delete (only from this gallery, the cloud copy stays)'
  if (fate === 'entry') return 'Delete (only from the gallery)'
  return mac ? 'Delete (moves the file to the Trash)' : 'Delete (moves the file to the Recycle Bin)'
}

/**
 * Whether the player of a result draws its own controls.
 *
 * A video whose file cannot be read still drew them, and the line saying so
 * lay on top: "0:00" and the play button shone through the sentence (persona
 * walk, 09.10.2026, Fund 26). There is nothing to play, so the player goes
 * without controls for as long as the file is missing, on every platform.
 */
export function playerHasControls(unavailable: boolean): boolean {
  return !unavailable
}

/**
 * The room an unreadable video keeps. A video without a file is the
 * browser's 300 by 150 box, too low for the icon and three lines.
 */
export const UNAVAILABLE_VIDEO_BOX = 'min-w-[360px] min-h-[200px] bg-black'
