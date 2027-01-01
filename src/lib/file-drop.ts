/**
 * Dropping a file wherever one can be picked (A217, issue #498).
 *
 * Most places in Create took a picture or a video only through their file
 * dialog. A file dropped there did nothing, and one dropped beside a place
 * could make the web view open the file instead of LU. Now a place only marks
 * itself, and the one pair of listeners here does the rest:
 *
 *   data-file-drop             a dropped file goes into the first file field
 *                              inside that takes its kind (`accept`)
 *   data-file-drop="name"      the field marked data-file-drop-for="name"
 *                              comes first
 *   data-file-drop="as-picked" the field takes any file and says itself what
 *                              is wrong with it
 *
 * The file arrives exactly as from the dialog: the field gets it and a
 * `change` event, so the place needs no second way in. Places with a drop
 * handler of their own keep it: what they have handled (preventDefault)
 * never gets here. A file that fits no place is refused, never opened.
 */
import { DROP_WITHOUT_FILES } from './chat-drop'

const TYPE_OF_ENDING: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4',
  pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', md: 'text/markdown',
}

const endingOf = (name: string) => /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? ''

/** What a file is by its name, '' when that says nothing. */
export const typeOfName = (name: string): string => TYPE_OF_ENDING[endingOf(name)] ?? ''

/** Whether a file field with this `accept` takes the file. */
export function accepts(accept: string, file: Pick<File, 'name' | 'type'>): boolean {
  const wanted = accept.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean)
  if (wanted.length === 0) return true
  const type = (file.type || typeOfName(file.name)).toLowerCase()
  return wanted.some((w) => (w.startsWith('.') ? `.${endingOf(file.name)}` === w
    : w.endsWith('/*') ? type.startsWith(w.slice(0, -1))
      : type === w))
}

/** True for a drag that brings files. On Linux the web view may list only
 *  their address (lib/linux-file-drop). */
function bringsFiles(data: Pick<DataTransfer, 'types'> | null | undefined, linux: boolean): boolean {
  const types = Array.from(data?.types ?? [])
  return types.includes('Files') || (linux && types.includes('text/uri-list'))
}

/** The file fields of a place, the one it names first. A folder field and a
 *  locked one are none. */
function fieldsOf(place: HTMLElement): HTMLInputElement[] {
  const all = Array.from(place.querySelectorAll<HTMLInputElement>('input[type=file]')).filter((i) => !i.disabled && !i.hasAttribute('webkitdirectory'))
  const first = place.dataset.fileDrop
  return first ? [...all.filter((i) => i.dataset.fileDropFor === first), ...all.filter((i) => i.dataset.fileDropFor !== first)] : all
}

interface Place { el: HTMLElement; fields: HTMLInputElement[] }

/** The marked places around `target` that have a field, the closest first. A
 *  window on top keeps its drops: what lies under it takes none. */
function placesAround(target: EventTarget | null): Place[] {
  const out: Place[] = []
  const on = target instanceof Element ? target : null
  const top = on?.closest('[role=dialog]')
  let el = on?.closest<HTMLElement>('[data-file-drop]') ?? null
  for (; el && (!top || top.contains(el)); el = el.parentElement?.closest<HTMLElement>('[data-file-drop]') ?? null) {
    const fields = fieldsOf(el)
    if (fields.length > 0) out.push({ el, fields })
  }
  return out
}

/** Puts the files into the field as its dialog would. */
function fill(field: HTMLInputElement, files: File[]): void {
  const data = new DataTransfer()
  for (const f of field.multiple ? files : files.slice(0, 1)) data.items.add(f)
  field.files = data.files
  field.dispatchEvent(new Event('change', { bubbles: true }))
}

/** What a place is told that got a file it does not take. */
function notThis(fields: HTMLInputElement[]): string {
  const kinds = ([['video', 'a video (MP4, MOV or WebM)'], ['image', 'a picture (PNG, JPG or WebP)'], ['audio', 'an audio file']] as const)
    .filter(([kind]) => fields.some((f) => f.accept.includes(`${kind}/`)))
    .map(([, words]) => words)
  return kinds.length > 0 ? `This place takes ${kinds.join(' or ')}.` : 'That file type is not supported here.'
}

/** Listens for the whole page. `say` shows a refusal. Returns the way out. */
export function installFileDrop(say: (text: string) => void, linux = false, page: Document = document): () => void {
  // A drag that began in LU (a gallery picture) is not a file from outside.
  let own = false
  const start = () => { own = true }
  const end = () => { own = false }
  let marked: HTMLElement | null = null
  const mark = (el: HTMLElement | null) => {
    if (marked === el) return
    marked?.removeAttribute('data-file-over')
    el?.setAttribute('data-file-over', '')
    marked = el
  }
  const over = (e: DragEvent) => {
    if (e.defaultPrevented) { mark(null); return }
    if (own || !bringsFiles(e.dataTransfer, linux)) return
    const place = placesAround(e.target)[0]
    // Only an address, and no place here: it may be a link for a text field.
    if (!place && !e.dataTransfer?.types.includes('Files')) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = place ? 'copy' : 'none'
    mark(place?.el ?? null)
  }
  // Out of the window: the last leave names nothing it goes to.
  const leave = (e: DragEvent) => { if (!e.relatedTarget) mark(null) }
  const unmark = () => mark(null)
  const drop = (e: DragEvent) => {
    if (own || e.defaultPrevented || !bringsFiles(e.dataTransfer, linux)) return
    e.preventDefault()
    const places = placesAround(e.target)
    if (places.length === 0) return
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length === 0) { say(DROP_WITHOUT_FILES_HERE); return }
    for (const { el, fields } of places) {
      if (el.dataset.fileDrop === 'as-picked') { fill(fields[0], files); return }
      for (const field of fields) {
        const taken = files.filter((f) => accepts(field.accept, f))
        if (taken.length > 0) { fill(field, taken); return }
      }
    }
    say(notThis(places[0].fields))
  }
  page.addEventListener('dragstart', start, true)
  page.addEventListener('dragend', end, true)
  // First of all, because a place may keep its drop to itself.
  page.addEventListener('drop', unmark, true)
  page.addEventListener('dragover', over)
  page.addEventListener('dragleave', leave)
  page.addEventListener('drop', drop)
  return () => {
    mark(null)
    page.removeEventListener('dragstart', start, true)
    page.removeEventListener('dragend', end, true)
    page.removeEventListener('drop', unmark, true)
    page.removeEventListener('dragover', over)
    page.removeEventListener('dragleave', leave)
    page.removeEventListener('drop', drop)
  }
}

/** DROP_WITHOUT_FILES names the paperclip of the chat; here it is a click. */
export const DROP_WITHOUT_FILES_HERE = DROP_WITHOUT_FILES.replace(/Attach it .*$/, 'Click the place and pick it there.')
