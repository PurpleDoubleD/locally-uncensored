import { useEffect, useMemo, useRef } from 'react'
import SyntaxHighlighter from 'react-syntax-highlighter/dist/esm/prism-light'
import { CODE_THEME_DARK, CODE_THEME_LIGHT, highlightLanguageFor } from '../chat/CodeBlock'
import { useSettingsStore } from '../../stores/settingsStore'

/** Above this a file is shown without colours: the highlighter would hold the
 *  window for seconds. */
const HIGHLIGHT_CHARS = 80_000

/**
 * A whole file with line numbers, and a line that can be jumped to. The code
 * block of the chat starts folded to four lines and has no numbers, which is
 * right in an answer and wrong for reading a file.
 */
export function CodeText({ text, language, line, lineSeq }: { text: string; language: string; line?: number; lineSeq?: number }) {
  const light = useSettingsStore((s) => s.settings.theme === 'light')
  const box = useRef<HTMLDivElement>(null)
  const lang = text.length > HIGHLIGHT_CHARS ? 'text' : highlightLanguageFor(language)

  useEffect(() => {
    if (!line) return
    box.current?.querySelector(`[data-line="${line}"]`)?.scrollIntoView({ block: 'center' })
  }, [line, lineSeq, text])

  return useMemo(() => (
    <div ref={box} className="t-mono min-w-max py-1 leading-5 [font-variant-ligatures:none]" data-testid="file-text">
      <SyntaxHighlighter
        language={lang}
        style={light ? CODE_THEME_LIGHT : CODE_THEME_DARK}
        showLineNumbers
        wrapLines
        lineNumberStyle={{ minWidth: '2.75em', paddingRight: '0.9em', opacity: 0.45, userSelect: 'none', fontStyle: 'normal' }}
        lineProps={(n: number) => ({
          'data-line': n,
          style: { display: 'block', ...(n === line ? { background: 'var(--color-lu-accent-soft, rgba(124, 92, 255, 0.16))' } : {}) },
        })}
        customStyle={{ margin: 0, padding: 0, background: 'transparent', fontSize: 'inherit', lineHeight: 'inherit', overflow: 'visible' }}
        codeTagProps={{ style: { background: 'transparent', fontFamily: 'inherit', fontSize: 'inherit', lineHeight: 'inherit' } }}
      >
        {text.replace(/\n$/, '')}
      </SyntaxHighlighter>
    </div>
  ), [text, lang, light, line])
}
