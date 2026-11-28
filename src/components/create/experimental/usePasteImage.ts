// W71 (Discord general, 26.11.2026): a picture on the clipboard goes into
// Create with Ctrl+V or Cmd+V, as it does in the chat (ChatInput). Text on
// the clipboard stays an ordinary paste: only an image file is taken, and a
// paste a field has already handled (defaultPrevented) is left alone.
import { useEffect, useRef, type RefObject } from 'react'

/** The first image file on the clipboard, or null. */
export function pastedImageFile(data: DataTransfer | null | undefined): File | null {
  if (!data) return null
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) return file
  }
  // Some WebViews fill `files` only.
  return Array.from(data.files ?? []).find((f) => f.type.startsWith('image/')) ?? null
}

/**
 * Hands a pasted image to `take` while the stage is on screen. `take` null:
 * this face of Create has no place for a picture, and the paste stays as it is.
 */
export function usePasteImage(stageRef: RefObject<HTMLElement | null>, take: ((file: File) => void) | null): void {
  const latest = useRef(take)
  // The newest handler, without listening anew on every render.
  useEffect(() => { latest.current = take })
  const active = take !== null
  useEffect(() => {
    if (!active) return
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !latest.current) return
      const stage = stageRef.current
      if (!stage || !stage.isConnected || stage.getClientRects().length === 0) return
      const file = pastedImageFile(e.clipboardData)
      if (!file) return
      e.preventDefault()
      latest.current(file)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [active, stageRef])
}
