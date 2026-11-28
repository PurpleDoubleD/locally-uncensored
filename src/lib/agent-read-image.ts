/**
 * W76 (3.1.4, GitHub #274): the agent looks at a picture on the disk.
 *
 * `image_read` takes a picture out of the agent's folder, through the same
 * jail as file_read (fs_read_bytes, commands/filesystem.rs `resolve_path`),
 * scales it the way a chat attachment is scaled (prepareChatImage) and parks
 * it here under a number. The tool result is text and names that number; the
 * loop hands the picture to the model as the next message, the same way a
 * generated image or a screenshot reaches it (api/vision-feedback.ts). The
 * picture is handed out once and never stored with the chat.
 *
 * A model that cannot read pictures gets no picture and is told so in the
 * tool result, so it can tell the user. No other model steps in: see
 * BLIND_MODEL_TEXT.
 */

export const IMAGE_READ_TOOL = 'image_read'

/** What the tool reads. Pictures every web view of LU decodes. */
export const IMAGE_READ_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] as const

/**
 * Pictures image_read may hand on in one round of tool calls. The model asked
 * for each of them, so they go, up to the number the send copy keeps of them
 * (context-images READ_PICTURES_KEPT): one more would be stripped again
 * before the model saw it.
 */
export const MAX_READ_PICTURES_PER_ROUND = 4

/** For a picture over that number: said instead of a picture that never comes. */
export function pictureNotAttachedText(name: string): string {
  return `The picture ${name} was opened but not attached: at most ${MAX_READ_PICTURES_PER_ROUND} pictures go along at once. Open it again with image_read on its own.`
}

/** The ceiling of the byte door (filesystem.rs READ_BYTES_CAP). */
export const IMAGE_READ_MAX_BYTES = 16 * 1024 * 1024

/**
 * Longest edge the model gets. Vision encoders work on a few hundred to about
 * 1500 pixels; a 4000 px photo only costs memory and context on the way.
 */
export const IMAGE_READ_MAX_EDGE = 1536

export interface ParkedPicture {
  data: string
  mimeType: string
  name: string
}

const KEEP = 4
const parked = new Map<number, ParkedPicture>()
let next = 1

/** Park a picture for the loop and return its number. */
export function parkPicture(picture: ParkedPicture): number {
  const id = next++
  parked.set(id, picture)
  while (parked.size > KEEP) {
    const oldest = parked.keys().next().value
    if (oldest === undefined) break
    parked.delete(oldest)
  }
  return id
}

/** Hand the picture out once. */
export function takePicture(id: number): ParkedPicture | null {
  const picture = parked.get(id) ?? null
  parked.delete(id)
  return picture
}

/** Test-only. */
export function __resetParkedPictures(): void {
  parked.clear()
  thumbs.clear()
  next = 1
}

/**
 * A small copy for the tool block, so the user sees which picture the agent
 * opened. Kept for this session only, never written into the chat: after a
 * restart the block names the file and shows no picture.
 */
export const THUMB_EDGE = 320
const THUMBS_KEEP = 60
const thumbs = new Map<number, ParkedPicture>()

export function keepThumb(id: number, thumb: ParkedPicture): void {
  thumbs.set(id, thumb)
  while (thumbs.size > THUMBS_KEEP) {
    const oldest = thumbs.keys().next().value
    if (oldest === undefined) break
    thumbs.delete(oldest)
  }
}

export function thumbFor(id: number | null): ParkedPicture | null {
  return id === null ? null : thumbs.get(id) ?? null
}

const MARKER = /\[picture (\d+)\]/g

export function pictureMarker(id: number): string {
  return `[picture ${id}]`
}

/** The newest picture a tool result names, or null. */
export function pictureIdInResult(result: string): number | null {
  let last: number | null = null
  for (const match of result.matchAll(MARKER)) last = Number(match[1])
  return last
}

/** A question asked at most once; later calls get the same answer. */
export function onceAsked<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | null = null
  return () => (answer ??= ask())
}

export function extensionOf(path: string): string {
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function isReadableImagePath(path: string): boolean {
  return (IMAGE_READ_EXTENSIONS as readonly string[]).includes(extensionOf(path))
}

export function isWebAddress(path: string): boolean {
  return /^(?:https?|ftp|data|blob):/i.test(path.trim())
}

/**
 * Why no installed vision model steps in for a model without eyes:
 * - it is a second model next to the one the user picked, so on most cards
 *   one of them is unloaded and loaded again (make_room) for every picture,
 *   which is minutes in the middle of a run;
 * - the model the user is talking to would only get another model's words
 *   about the picture and could not check a detail, which is the job here
 *   (find the right picture, judge an own render);
 * - it would change the model behind the user's back.
 * So the model says it cannot see, and the user picks one that can.
 */
export const BLIND_MODEL_TEXT =
  'Error: the model answering in this chat cannot read pictures, so the picture was not opened. '
  + 'Tell the user in one sentence that this model cannot look at images and that a model which reads images can. '
  + 'Do not guess what the picture shows.'

export function notAnImageText(path: string): string {
  return `Error: ${path} is not a picture image_read can open. It reads ${IMAGE_READ_EXTENSIONS.join(', ')}. `
    + 'For a text file use file_read.'
}

export const NO_WEB_TEXT =
  'Error: image_read opens pictures in the agent folder only, never from the web. '
  + 'For a page use web_fetch; to look at a picture, save it into the folder first or ask the user to.'

export function tooLargeText(path: string, bytes: number): string {
  const mb = (n: number) => `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`
  return `Error: ${path} is ${mb(bytes)}, and image_read opens pictures up to ${mb(IMAGE_READ_MAX_BYTES)}. `
    + 'Ask the user for a smaller copy.'
}
