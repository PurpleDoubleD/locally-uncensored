import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import { HtmlPreviewPanel } from './HtmlPreviewPanel'
import { MOTION_S } from '../ui/motion'

interface Props {
  code: string
  language?: string
  onClose: () => void
}

/**
 * The large view of a snippet the MODEL produced (B29). The page and its
 * rules are the inline panel's (HtmlPreviewPanel): scripts run, never with
 * `allow-same-origin`, from the loopback preview server with its own closed
 * policy.
 *
 * The old "open in browser" button is gone: it handed a data: URL to
 * openExternal, which refuses data: URLs, so it never did anything.
 *
 * Drawn on document.body, out of the chat. A message of the list is its own
 * box for layout and paint, so a `fixed inset-0` drawn in place was cut to the
 * chat column: under the sidebar on the left, under the composer at the
 * bottom, the Mobile and Tablet buttons half hidden (Mac test 3.1.7, finding
 * 1). Same way out as the screenshot strip and the chat image. The panel and
 * its frame are unchanged, so is everything that keeps the page apart.
 */
export function HtmlPreviewModal({ code, language, onClose }: Props) {
  // Esc closes, matching every other overlay in the app. The dialog takes the
  // focus when it opens, so Esc works before anybody clicks; the page inside
  // the frame keeps its own keys once it has the focus.
  const dialogRef = useRef<HTMLDivElement>(null)
  useEffect(() => { dialogRef.current?.focus() }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-[200] flex items-center justify-center lu-dialog-scrim p-4"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: MOTION_S.base }}
        onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
      >
        <motion.div
          className="lu-dialog rounded-lg outline-none flex flex-col overflow-hidden w-full max-w-[95vw] h-[calc(90vh/var(--ui-scale))] max-h-[900px]"
          initial={{ scale: 0.96, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.96, opacity: 0 }}
          transition={{ duration: MOTION_S.base }}
          role="dialog"
          aria-modal="true"
          ref={dialogRef}
          tabIndex={-1}
          aria-label={`HTML preview (${language || 'html'})`}
        >
          <HtmlPreviewPanel code={code} language={language} variant="modal" onClose={onClose} />
        </motion.div>
      </motion.div>
    </AnimatePresence>,
    document.body,
  )
}
