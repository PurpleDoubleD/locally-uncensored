/**
 * Linux: a drop gets its files from the app (issue #498, A62).
 *
 * WebKitGTK tells the page that a file was dropped and can leave out the file
 * itself, so every drop place did nothing. GTK names the files to the app
 * (src-tauri linux_drop.rs). Here each drop from outside is held back at the
 * window before any place sees it, the files are collected, and the same drop
 * is sent again with them. No drop place needs to know.
 *
 * When the app names none, the drop goes on with what the page had.
 */
import { isLinux } from '../api/backend'
import { isTauri } from '../api/in-tauri'
import { DROP_WITHOUT_FILES_HERE, typeOfName } from './file-drop'

interface Dropped { id: number; files: { name: string; size: number }[] }

export interface LinuxDropDeps {
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>
}

const defaults: LinuxDropDeps = {
  invoke: async (command, args) => (await import('@tauri-apps/api/core')).invoke(command, args),
}

const bytesOf = (answer: ArrayBuffer | Uint8Array | number[]): Uint8Array<ArrayBuffer> =>
  (answer instanceof ArrayBuffer ? new Uint8Array(answer) : Uint8Array.from(answer))

/** The files of the drop that just happened, as the app read them. */
export async function collectDropped(deps: LinuxDropDeps = defaults): Promise<File[]> {
  const { id, files } = await deps.invoke<Dropped>('dropped_files')
  try {
    const out: File[] = []
    for (const [index, { name, size }] of files.entries()) {
      const parts: Uint8Array<ArrayBuffer>[] = []
      for (let offset = 0; offset < size;) {
        const part = bytesOf(await deps.invoke('dropped_file_part', { id, index, offset }))
        if (part.length === 0) break
        parts.push(part)
        offset += part.length
      }
      out.push(new File(parts, name, { type: typeOfName(name) }))
    }
    return out
  } finally {
    void deps.invoke('dropped_files_done', { id }).catch(() => {})
  }
}

/** A drop from a file manager. WebKitGTK may list only its address. A link
 *  out of a browser is none: it belongs to the text field it falls on. */
function fromFileManager(data: DataTransfer | null): boolean {
  const types = Array.from(data?.types ?? [])
  if (types.includes('Files')) return true
  if (!data || !types.includes('text/uri-list')) return false
  const address = data.getData('text/uri-list').trim()
  return !address || /^file:/im.test(address)
}

/** The same drop once more, with the files. Without any it still says that
 *  something was dropped, so the place can say that it did not arrive. */
function again(e: DragEvent, target: EventTarget, files: File[]): void {
  const data = new DataTransfer()
  for (const f of files) data.items.add(f)
  if (files.length === 0) data.setData('text/uri-list', 'file:')
  target.dispatchEvent(new DragEvent('drop', {
    bubbles: true, cancelable: true, composed: true, dataTransfer: data,
    clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY,
  }))
}

/** `say` shows that a drop did not arrive. */
export function installLinuxFileDrop(say: (text: string) => void, deps: LinuxDropDeps = defaults): () => void {
  if (!isLinux() || !isTauri()) return () => {}
  // A drag that began in LU (a gallery picture) is the page's own.
  let own = false
  const start = () => { own = true }
  const end = () => { own = false }
  const drop = (e: DragEvent) => {
    // The one sent again is not from the user and passes.
    if (!e.isTrusted || own || !fromFileManager(e.dataTransfer) || !e.target) return
    e.preventDefault()
    e.stopImmediatePropagation()
    const target = e.target
    // Read now: the browser takes them away when the event is over.
    const had = Array.from(e.dataTransfer?.files ?? [])
    void collectDropped(deps).catch((): File[] => []).then((files) => {
      const all = files.length > 0 ? files : had
      if (all.length === 0) say(DROP_WITHOUT_FILES_HERE)
      again(e, target, all)
    })
  }
  window.addEventListener('dragstart', start, true)
  window.addEventListener('dragend', end, true)
  window.addEventListener('drop', drop, true)
  return () => {
    window.removeEventListener('dragstart', start, true)
    window.removeEventListener('dragend', end, true)
    window.removeEventListener('drop', drop, true)
  }
}
