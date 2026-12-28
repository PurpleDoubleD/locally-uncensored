/**
 * From the conversation into the right panel: a file at a line, the changes of
 * a file, a page. Every function does nothing and says so (false) while no
 * panel is on screen (Compare, a phone, a test of one block).
 */
import { useChatStore } from '../stores/chatStore'
import { useSidePanelStore, type PreviewTarget } from '../stores/sidePanelStore'
import { isNarrowViewport, useUIStore } from '../stores/uiStore'

function here() {
  const mounted = useSidePanelStore.getState().mounted
  const id = useChatStore.getState().activeConversationId
  return mounted && id ? { ...mounted, id } : null
}

export function jumpToFile(path: string, line?: number): boolean {
  const at = here()
  if (!at?.files) return false
  useSidePanelStore.getState().showFile(at.surface, at.id, path, line)
  return true
}

export function jumpToChange(path: string): boolean {
  const at = here()
  if (!at?.files) return false
  useSidePanelStore.getState().showChange(at.surface, at.id, path)
  return true
}

export function jumpToResult(resultId: string): boolean {
  const at = here()
  if (!at) return false
  useSidePanelStore.getState().showResult(at.surface, at.id, resultId)
  return true
}

/** A page beside the conversation. In a narrow window it would cover it, so
 *  the block shows it in place there. */
export function jumpToPreview(target: PreviewTarget): boolean {
  const at = here()
  if (!at || isNarrowViewport(useUIStore.getState().viewportWidth)) return false
  useSidePanelStore.getState().showPreview(at.surface, at.id, target)
  return true
}

const FILE_REF = /^((?:[A-Za-z]:[\\/]|~?[\\/])?(?:[\w@.()[\]-]+[\\/])*[\w@.()[\]-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d+)(?:[-:]\d+)?)?$/

/** `src/app.ts:42` in an answer, as a file and a line. A bare name without a
 *  folder or a line ("Node.js", "package.json") stays plain text. */
export function fileRef(text: string): { path: string; line?: number } | null {
  if (text.length > 300) return null
  const m = FILE_REF.exec(text)
  if (!m || (!m[2] && !/[\\/]/.test(m[1]))) return null
  return { path: m[1], ...(m[2] ? { line: Number(m[2]) } : {}) }
}
