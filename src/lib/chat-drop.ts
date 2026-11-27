// A62 (Discord, 22.11.2026, Linux Mint): dragging a picture onto the chat
// field showed the drop marking, then nothing happened. LU leaves the
// window's own drag and drop off (tauri.conf.json, dragDropEnabled), so a
// drop is the web view's. WebKitGTK hands such a drop over with the file's
// address and without the file, and the page may not read a file by its
// address. Until LU reads dropped files itself, a drop that brings no file
// says so and names the way that works.

/** What a drop without a file is told. */
export const DROP_WITHOUT_FILES = 'The dropped file did not reach LU. Attach it with the paperclip next to the message field.'

/** A drop of something from outside the page (a file manager) that arrived
 *  without the file itself. Dropped text is not meant. */
export function dropMissedItsFiles(data: Pick<DataTransfer, 'files' | 'types'> | null | undefined): boolean {
  if (!data || data.files?.length) return false
  const types = Array.from(data.types ?? [])
  return types.includes('Files') || types.includes('text/uri-list')
}
