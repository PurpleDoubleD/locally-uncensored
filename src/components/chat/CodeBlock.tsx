import { lazy, memo, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
// PrismLight, NOT the `Prism` barrel. The barrel pulls refractor's ~300
// grammars into the boot chunk (~570 kB of a 2.61 MB App chunk) for a
// highlighter that realistically sees a dozen languages. PrismLight ships the
// engine only; every grammar below is an explicit opt-in.
import SyntaxHighlighter from 'react-syntax-highlighter/dist/esm/prism-light'
// Deep path on purpose: `styles/prism` is a barrel over 46 themes.
import oneDark from 'react-syntax-highlighter/dist/esm/styles/prism/one-dark'
import a11yOneLight from 'react-syntax-highlighter/dist/esm/styles/prism/a11y-one-light'
import { useSettingsStore } from '../../stores/settingsStore'
import { Copy, Check, ChevronDown, Play } from 'lucide-react'
import { codePieces } from '../../lib/code-pieces'

// Loaded on the first Preview click only: most chats never open one.
const HtmlPreviewPanel = lazy(() => import('./HtmlPreviewPanel').then((m) => ({ default: m.HtmlPreviewPanel })))
const HtmlPreviewModal = lazy(() => import('./HtmlPreviewModal').then((m) => ({ default: m.HtmlPreviewModal })))

// ── Grammars ───────────────────────────────────────────────────────────────
//
// What an LLM chat realistically emits, plus everything the Explorer's file
// preview can ask for (see LANGUAGE in lib/file-preview.ts) — a preview that
// silently lost its colours would be a regression, not a saving.
//
// refractor resolves a grammar's own dependencies on registration (tsx pulls
// jsx + typescript, cpp pulls c, csharp pulls clike, php pulls
// markup-templating), so the list stays at the languages a user can name.
import bash from 'react-syntax-highlighter/dist/esm/languages/prism/bash'
import batch from 'react-syntax-highlighter/dist/esm/languages/prism/batch'
import c from 'react-syntax-highlighter/dist/esm/languages/prism/c'
import cpp from 'react-syntax-highlighter/dist/esm/languages/prism/cpp'
import csharp from 'react-syntax-highlighter/dist/esm/languages/prism/csharp'
import css from 'react-syntax-highlighter/dist/esm/languages/prism/css'
import dart from 'react-syntax-highlighter/dist/esm/languages/prism/dart'
import diff from 'react-syntax-highlighter/dist/esm/languages/prism/diff'
import docker from 'react-syntax-highlighter/dist/esm/languages/prism/docker'
import go from 'react-syntax-highlighter/dist/esm/languages/prism/go'
import graphql from 'react-syntax-highlighter/dist/esm/languages/prism/graphql'
import groovy from 'react-syntax-highlighter/dist/esm/languages/prism/groovy'
import hcl from 'react-syntax-highlighter/dist/esm/languages/prism/hcl'
import ini from 'react-syntax-highlighter/dist/esm/languages/prism/ini'
import java from 'react-syntax-highlighter/dist/esm/languages/prism/java'
import javascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript'
import json from 'react-syntax-highlighter/dist/esm/languages/prism/json'
import jsx from 'react-syntax-highlighter/dist/esm/languages/prism/jsx'
import kotlin from 'react-syntax-highlighter/dist/esm/languages/prism/kotlin'
import less from 'react-syntax-highlighter/dist/esm/languages/prism/less'
import lua from 'react-syntax-highlighter/dist/esm/languages/prism/lua'
import makefile from 'react-syntax-highlighter/dist/esm/languages/prism/makefile'
import markdown from 'react-syntax-highlighter/dist/esm/languages/prism/markdown'
import markup from 'react-syntax-highlighter/dist/esm/languages/prism/markup'
import php from 'react-syntax-highlighter/dist/esm/languages/prism/php'
import powershell from 'react-syntax-highlighter/dist/esm/languages/prism/powershell'
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python'
import r from 'react-syntax-highlighter/dist/esm/languages/prism/r'
import ruby from 'react-syntax-highlighter/dist/esm/languages/prism/ruby'
import rust from 'react-syntax-highlighter/dist/esm/languages/prism/rust'
import scss from 'react-syntax-highlighter/dist/esm/languages/prism/scss'
import sql from 'react-syntax-highlighter/dist/esm/languages/prism/sql'
import swift from 'react-syntax-highlighter/dist/esm/languages/prism/swift'
import toml from 'react-syntax-highlighter/dist/esm/languages/prism/toml'
import tsx from 'react-syntax-highlighter/dist/esm/languages/prism/tsx'
import typescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript'
import yaml from 'react-syntax-highlighter/dist/esm/languages/prism/yaml'

/**
 * The grammars registered above, keyed by the name refractor knows them as.
 *
 * Left unannotated on purpose: the imports above carry refractor's own `Syntax`
 * type (see `src/types/react-syntax-highlighter.d.ts`), so inference hands
 * `registerLanguage` a checked grammar. Widening this to `Record<string,
 * unknown>` would only put the cast back.
 */
const GRAMMARS = {
  bash, batch, c, cpp, csharp, css, dart, diff, docker, go, graphql, groovy,
  hcl, ini, java, javascript, json, jsx, kotlin, less, lua, makefile, markdown,
  markup, php, powershell, python, r, ruby, rust, scss, sql, swift, toml, tsx,
  typescript, yaml,
}

for (const [name, grammar] of Object.entries(GRAMMARS)) {
  SyntaxHighlighter.registerLanguage(name, grammar)
}

/**
 * Names refractor answers to once the grammars above are registered — the
 * canonical ids plus the aliases each grammar brings with it (bash→sh/shell,
 * typescript→ts, python→py, markup→html/xml/svg, csharp→cs, …).
 *
 * Hardcoded rather than read from refractor so nothing outside this file has
 * to import the transitive dependency; `CodeBlock.test.ts` cross-checks the
 * set against refractor's real `listLanguages()` so it cannot drift.
 *
 * refractor's built-in plain-text family (`plain`, `plaintext`, `text`, `txt`)
 * is deliberately NOT in here: those must normalise to 'text', which is the
 * branch the highlighter short-circuits before it ever consults a grammar.
 */
export const PRISM_LANGUAGES: ReadonlySet<string> = new Set([
  'atom', 'bash', 'batch', 'c', 'clike', 'cpp', 'cs', 'csharp', 'css', 'dart',
  'diff', 'docker', 'dockerfile', 'dotnet', 'go', 'graphql', 'groovy', 'hcl',
  'html', 'ini', 'java', 'javascript', 'js', 'json', 'jsx', 'kotlin', 'kt',
  'kts', 'less', 'lua', 'makefile', 'markdown', 'markup', 'markup-templating',
  'mathml', 'md', 'php', 'powershell', 'py', 'python', 'r', 'rb', 'rss',
  'ruby', 'rust', 'scss', 'sh', 'shell', 'sql', 'ssml', 'svg', 'swift', 'toml',
  'ts', 'tsx', 'typescript', 'webmanifest', 'xml', 'yaml', 'yml',
])

/**
 * Fence tags LLMs write that refractor has no alias for. Everything else is
 * either a real id, a real alias, or unknown.
 */
const LANGUAGE_ALIASES: Record<string, string> = {
  'c#': 'csharp',
  'c++': 'cpp',
  console: 'bash',
  golang: 'go',
  htm: 'markup',
  jsonc: 'json',
  objectivec: 'c',
  'obj-c': 'c',
  shellsession: 'bash',
  'shell-session': 'bash',
  terraform: 'hcl',
  tf: 'hcl',
  rs: 'rust',
  zsh: 'bash',
}

/**
 * Map a fence tag onto a grammar this build actually ships.
 *
 * Unknown tags must land on plain text, never on a throw: the highlighter's
 * own refractor path does catch the "not registered" error, but relying on a
 * library's catch to keep the chat rendering is not a guarantee. Returning
 * 'text' takes the documented no-highlight branch instead.
 */
export function highlightLanguageFor(language?: string): string {
  if (!language) return 'text'
  const key = language.trim().toLowerCase()
  if (!key) return 'text'
  const mapped = LANGUAGE_ALIASES[key] ?? key
  return PRISM_LANGUAGES.has(mapped) ? mapped : 'text'
}

interface Props {
  code: string
  language?: string
}

const COLLAPSE_THRESHOLD = 4 // lines — always start collapsed unless very short

const HTML_LANG_TAGS = new Set(['html', 'htm', 'xhtml', 'svg'])

/**
 * Decide whether a code block should offer the Preview chip that opens
 * HtmlPreviewModal. Err on the side of NOT previewing: a fragment like
 * `<div>foo</div>` could just as well be JSX / Vue / Angular template,
 * and rendering those as raw HTML in a sandboxed iframe is useless.
 *
 * Positive by language tag: html, htm, xhtml, svg (case-insensitive).
 * Positive by content: starts with `<!doctype html`, `<html`, or an
 * `<svg xmlns=` that carries the xmlns attribute (leading whitespace ok).
 * Everything else → false.
 */
export function isHtmlSnippet(code: string, language?: string): boolean {
  if (language && HTML_LANG_TAGS.has(language.toLowerCase())) return true
  if (!code) return false
  const trimmed = code.trimStart()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('<!doctype html')) return true
  if (lower.startsWith('<html')) return true
  if (lower.startsWith('<svg') && /<svg[^>]*\bxmlns\s*=/.test(trimmed)) return true
  return false
}

/**
 * The code colours per mode (3.1.0, P-M). Until then every block used the
 * dark theme on a 30 % black wash, also in light mode: on white that is a
 * mid grey under dark-theme colours, and plain code measured 1.02:1 there,
 * comments 2.9:1. Light mode now takes a11y-one-light, whose every token
 * reaches 4.5:1 on its pale ground. Dark mode keeps one-dark, with the
 * comments lifted from 3.0:1 to about 5:1 and the template-string braces
 * from 3.9:1 (__tests__/code-colours-read.test.ts).
 */
const LIFTED_COMMENT = 'hsl(220, 10%, 58%)'
const lift = (key: string, color = LIFTED_COMMENT) => ({ ...oneDark[key], color })
const INTERPOLATION = '.language-javascript .token.template-string > .token.interpolation > .token.interpolation-punctuation.punctuation'
export const CODE_THEME_DARK: typeof oneDark = {
  ...oneDark,
  comment: lift('comment'),
  prolog: lift('prolog'),
  cdata: lift('cdata'),
  '.language-markdown .token.blockquote.punctuation': lift('.language-markdown .token.blockquote.punctuation'),
  '.language-markdown .token.hr.punctuation': lift('.language-markdown .token.hr.punctuation'),
  // The `${` `}` of a template string, a dim red at 3.9:1; one step lighter.
  [INTERPOLATION]: lift(INTERPOLATION, 'hsl(5, 60%, 62%)'),
}
export const CODE_THEME_LIGHT = a11yOneLight
/** The ground each theme is read on, over the pane. */
export const CODE_GROUND = { light: 'rgba(15, 23, 42, 0.035)', dark: 'rgba(0, 0, 0, 0.3)' } as const

const boxStyle = (light: boolean) => ({
  margin: 0,
  padding: '0.75rem',
  background: light ? CODE_GROUND.light : CODE_GROUND.dark,
  fontSize: '0.75rem',
})

/** From this length on a block that is still being written goes in pieces. */
const LIVE_PIECES_FROM = 4_000
/** Without new text for this long, the block counts as written. */
const WRITTEN_AFTER_MS = 1_000

/** True while `code` keeps changing. A block that arrives whole never is. */
function useBeingWritten(code: string): boolean {
  const [written, setWritten] = useState(code)
  useEffect(() => {
    if (written === code) return
    const timer = setTimeout(() => setWritten(code), WRITTEN_AFTER_MS)
    return () => clearTimeout(timer)
  }, [code, written])
  return written !== code
}

const Bare = ({ children }: { children?: ReactNode }) => <>{children}</>

/** One piece of a block being written: same text, not highlighted again. */
const CodePiece = memo(function CodePiece({ code, language, light }: { code: string; language: string; light: boolean }) {
  return (
    <SyntaxHighlighter language={language} style={light ? CODE_THEME_LIGHT : CODE_THEME_DARK} PreTag={Bare} CodeTag={Bare}>
      {code}
    </SyntaxHighlighter>
  )
})

/**
 * Memoised on its two props (GH #334). react-markdown builds a fresh element
 * for every block on every render, so while a long answer or thought streams
 * in, each frame used to highlight EVERY code block above the one that is
 * still growing. Profiled on a 3,000 token thought with a code block every
 * few lines: three quarters of the main thread went into the highlighter, and
 * at 17,000 tokens the window stopped answering. A finished block now keeps
 * its highlighted tree; only the block whose text changed is done again.
 */
export const CodeBlock = memo(function CodeBlock({ code, language }: Props) {
  const light = useSettingsStore((s) => s.settings.theme === 'light')
  const [copied, setCopied] = useState(false)
  const lineCount = code.split('\n').length
  const isLong = lineCount > COLLAPSE_THRESHOLD
  const [expanded, setExpanded] = useState(!isLong)
  // B29: the preview exists only after the user asks for it. It is component
  // state, never stored, so reopening a chat shows code and runs nothing.
  const canPreview = isHtmlSnippet(code, language)
  const [preview, setPreview] = useState<'off' | 'inline' | 'large'>('off')

  const handleCopy = () => {
    navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const displayCode = expanded ? code : code.split('\n').slice(0, COLLAPSE_THRESHOLD).join('\n')
  const theme = light ? CODE_THEME_LIGHT : CODE_THEME_DARK
  // GH #334: a long block written line by line was highlighted as a whole on
  // every token. While it grows it goes in pieces, inside the same box the
  // highlighter draws. A string or comment that spans two pieces has its right
  // colour once the block stands still and is highlighted as a whole.
  const inPieces = useBeingWritten(code) && displayCode.length > LIVE_PIECES_FROM
  // The highlighted tree, kept across renders that do not change the code
  // (Copy, the preview toggle): highlighting is the expensive part.
  const highlighted = useMemo(() => inPieces ? null : (
    <SyntaxHighlighter
      // The RAW tag stays in the header label above; only the highlighter
      // gets the normalised one, so an unknown fence still shows what the
      // model called it while rendering as plain text.
      language={highlightLanguageFor(language)}
      style={theme}
      customStyle={boxStyle(light)}
      // The theme gives the inner <code> its own background. It is an
      // inline element, so that colour showed as a band behind every line.
      codeTagProps={{ style: { background: 'transparent' } }}
    >
      {displayCode}
    </SyntaxHighlighter>
  ), [displayCode, language, light, theme, inPieces])

  return (
    <div className="relative group rounded-lg overflow-hidden my-1.5 border border-gray-200 dark:border-white/5">
      <div className="flex items-center justify-between px-3 py-1 bg-gray-50 dark:bg-white/5 border-b border-gray-200 dark:border-white/5">
        <span className="t-micro text-gray-400 font-mono">{language || 'code'}</span>
        <div className="flex items-center gap-3">
          {canPreview && (
            <button
              onClick={() => setPreview(preview === 'off' ? 'inline' : 'off')}
              className="flex items-center gap-1 t-micro text-gray-400 hover:text-gray-700 dark:hover:text-white transition-colors"
              aria-pressed={preview !== 'off'}
              data-testid="code-preview-button"
            >
              <Play size={11} />
              {preview === 'off' ? 'Preview' : 'Code'}
            </button>
          )}
          <button
            onClick={handleCopy}
            className="flex items-center gap-1 t-micro text-gray-400 hover:text-gray-700 dark:hover:text-white transition-colors"
            aria-label="Copy code"
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      {preview !== 'off' && (
        <Suspense fallback={null}>
          {preview === 'inline' && (
            // The panel has no width of its own (the frame is 100%), and an
            // answer bubble sizes to its content: without a wish the block
            // shrank to the toolbar (Mac run). 48rem, never wider than the column.
            <div className="h-[360px] w-[48rem] max-w-full" data-testid="code-preview-inline">
              <HtmlPreviewPanel
                code={code}
                language={language}
                variant="inline"
                onClose={() => setPreview('off')}
                onExpand={() => setPreview('large')}
              />
            </div>
          )}
          {preview === 'large' && (
            <HtmlPreviewModal code={code} language={language} onClose={() => setPreview('inline')} />
          )}
        </Suspense>
      )}
      {preview === 'off' && (
        <>
          {inPieces ? (
            <pre style={{ ...theme['pre[class*="language-"]'], ...boxStyle(light) }}>
              <code style={{ whiteSpace: 'pre', background: 'transparent' }}>
                {codePieces(displayCode).map((piece, i) => <CodePiece key={i} code={piece} language={highlightLanguageFor(language)} light={light} />)}
              </code>
            </pre>
          ) : highlighted}
          {isLong && (
            <button
              onClick={() => setExpanded(!expanded)}
              className="w-full flex items-center justify-center gap-1 py-1 bg-gray-50 dark:bg-white/5 text-[0.55rem] text-gray-400 hover:text-gray-700 dark:hover:text-white border-t border-gray-200 dark:border-white/5 transition-colors"
            >
              <ChevronDown size={9} className={`transition-transform ${expanded ? 'rotate-180' : ''}`} />
              {expanded ? 'Collapse' : `Show all ${lineCount} lines`}
            </button>
          )}
        </>
      )}
    </div>
  )
})
