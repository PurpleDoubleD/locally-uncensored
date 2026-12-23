import { useCallback, useEffect, useLayoutEffect, useRef, type Ref, type TextareaHTMLAttributes } from 'react'
import { settleScrollbar } from '../../lib/fit-textarea'

/**
 * GH #336: the text area of every field that keeps its size. It shows a
 * scrollbar only when its text is taller than the field (lib/fit-textarea.ts,
 * settleScrollbar), measured again when the text changes and when the field
 * changes size (a drag on its corner, a narrower panel). Fields that grow
 * with their text use fitTextarea instead (ChatInput, PromptField,
 * MessageBubble); lib/__tests__/every-textarea-has-the-scrollbar-fix-336.test.ts
 * holds that no other plain textarea comes back.
 */
export function TextArea({ ref, onInput, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  const own = useRef<HTMLTextAreaElement | null>(null)
  const setRef = useCallback((el: HTMLTextAreaElement | null) => {
    own.current = el
    if (typeof ref === 'function') ref(el)
    else if (ref) ref.current = el
  }, [ref])

  useLayoutEffect(() => {
    if (own.current) settleScrollbar(own.current)
  }, [props.value, props.placeholder, props.rows])

  useEffect(() => {
    const el = own.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(() => settleScrollbar(el))
    watch.observe(el)
    return () => watch.disconnect()
  }, [])

  return (
    <textarea
      {...props}
      ref={setRef}
      onInput={(e) => {
        settleScrollbar(e.currentTarget)
        onInput?.(e)
      }}
    />
  )
}
