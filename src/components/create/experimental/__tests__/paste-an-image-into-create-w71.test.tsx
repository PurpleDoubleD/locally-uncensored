// @vitest-environment jsdom
/**
 * W71 (Discord general, 26.11.2026): a picture on the clipboard should go into
 * Create, as Ctrl+V already does in the chat. The Stage hands a pasted image
 * to the place a drop would take it (Stage.tsx); this is the paste itself.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/paste-an-image-into-create-w71.test.tsx
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { createElement, useRef } from 'react'
import { pastedImageFile, usePasteImage } from '../usePasteImage'

const png = () => new File([new Uint8Array([137, 80, 78, 71])], 'clip.png', { type: 'image/png' })

/** A clipboard as the WebView hands it over: items, and files. */
function clipboard(entries: { file?: File; text?: string }[]) {
  const items = entries.map((e) => e.file
    ? { kind: 'file', type: e.file.type, getAsFile: () => e.file! }
    : { kind: 'string', type: 'text/plain', getAsFile: () => null })
  return { items, files: entries.flatMap((e) => (e.file ? [e.file] : [])) } as unknown as DataTransfer
}

function paste(data: DataTransfer, target: EventTarget = document.body) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
  Object.defineProperty(event, 'clipboardData', { value: data })
  target.dispatchEvent(event)
  return event
}

function Stage({ take, shown = true }: { take: ((f: File) => void) | null; shown?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  usePasteImage(ref, take)
  return createElement('div', { ref, 'data-shown': shown })
}

// jsdom lays nothing out; a stage on screen has a box.
function showStages(shown: boolean) {
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
    return (shown && this.dataset.shown === 'true' ? [{}] : []) as unknown as DOMRectList
  })
}

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('W71: Ctrl+V puts a clipboard picture into Create', () => {
  it('reads the image off the clipboard, text alone is no image', () => {
    const file = png()
    expect(pastedImageFile(clipboard([{ text: 'a prompt' }, { file }]))).toBe(file)
    expect(pastedImageFile(clipboard([{ text: 'a prompt' }]))).toBeNull()
    expect(pastedImageFile(clipboard([{ file: new File(['x'], 'notes.txt', { type: 'text/plain' }) }]))).toBeNull()
  })

  it('a pasted screenshot goes to the stage, and the paste is taken', () => {
    showStages(true)
    const take = vi.fn()
    render(createElement(Stage, { take }))
    const file = png()
    const event = paste(clipboard([{ file }]))
    expect(take).toHaveBeenCalledWith(file)
    expect(event.defaultPrevented).toBe(true)
  })

  it('text stays an ordinary paste into the prompt', () => {
    showStages(true)
    const take = vi.fn()
    render(createElement(Stage, { take }))
    const event = paste(clipboard([{ text: 'a castle at night' }]))
    expect(take).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('COUNTER-CHECK: nothing is taken where the tab has no place for a picture, off screen, or when a field took the paste', () => {
    showStages(true)
    const take = vi.fn()
    const { unmount } = render(createElement(Stage, { take: null }))
    paste(clipboard([{ file: png() }]))
    unmount()
    render(createElement(Stage, { take, shown: false }))
    paste(clipboard([{ file: png() }]))
    cleanup()
    render(createElement(Stage, { take }))
    const field = document.createElement('textarea')
    document.body.appendChild(field)
    field.addEventListener('paste', (e) => e.preventDefault())
    paste(clipboard([{ file: png() }]), field)
    expect(take).not.toHaveBeenCalled()
  })
})
