import { createContext, useContext, type ButtonHTMLAttributes, type ComponentType, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, ChevronDown, Square, X } from 'lucide-react'
import { useSidePanelStore, type PanelSection } from '../../stores/sidePanelStore'
import { ICON_SM } from '../ui/icon-size'
import { useT } from '../../i18n'

type Icon = ComponentType<{ size?: number | string; className?: string }>
type Data = { [key: `data-${string}`]: string | undefined }

/**
 * The three greys of the panel, one text colour thinned out like in the plan
 * of the chat (chat/PlanBar.tsx) and not `text-gray-N`: the contrast rescue in
 * index.css draws gray-500 almost as dark as gray-800 in light mode, so names
 * and notes would arrive as one tone. `NOTE` is 4.7:1 on white and 5.7:1 on
 * the dark pane.
 */
export const TITLE = 'text-gray-900 dark:text-gray-50'
export const NAME = 'text-gray-900/90 dark:text-gray-50/85'
export const NOTE = 'text-gray-900/60 dark:text-gray-50/55'
export const LINE = 'border-gray-200 dark:border-white/[0.06]'
const HOVER = 'hover:bg-gray-100 dark:hover:bg-white/[0.05]'
/** A line of text in the 12 px step, the size of the answers in the chat.
 *  `t-control` on the box around it brings the size, and with it the weight
 *  and leading of a button, which a line of text sets back. */
export const ROW_TEXT = 'font-normal leading-normal'

/** Stop, filled: an empty square in a list of tasks is a box to tick. */
export function StopIcon({ size, className = '' }: { size?: number | string; className?: string }) {
  return <Square size={size} className={`scale-75 fill-current ${className}`} />
}

/** A bare icon in a row or a head of the panel. `yes` and `no` are the two
 *  answers to a change that waits. */
export function PanelIconButton({ icon: Icon, label, spin, tone, className = '', ...rest }: {
  icon: Icon
  label: string
  spin?: boolean
  tone?: 'yes' | 'no'
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & { title?: string }) {
  return (
    <button
      type="button"
      title={rest.title ?? label}
      aria-label={label}
      {...rest}
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-40 disabled:pointer-events-none ${
        tone === 'yes' ? 'text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-500/15'
          : tone === 'no' ? 'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/15'
            : `${NOTE} hover:text-gray-900 dark:hover:text-gray-50 hover:bg-gray-200/70 dark:hover:bg-white/[0.08]`
      } ${className}`}
    >
      <Icon size={ICON_SM} className={spin ? 'animate-spin' : ''} />
    </button>
  )
}

/**
 * A row, inset and rounded like a row of the chat list. What can be pressed
 * beside the row itself (Stop, Open) is its sibling, never inside it.
 */
export function PanelRow({ lead, name, note, meta, actions, selected, inset = 0, title, onClick, expanded, testid, quiet, mono, ...data }: {
  lead?: ReactNode
  name: ReactNode
  note?: ReactNode
  meta?: ReactNode
  actions?: ReactNode
  selected?: boolean
  /** Extra room on the left, for the depth in a tree. */
  inset?: number
  title?: string
  onClick?: () => void
  expanded?: boolean
  testid?: string
  /** Something that is over. */
  quiet?: boolean
  /** A command or an address. */
  mono?: boolean
} & Data) {
  const text = (
    <>
      {lead !== undefined && <span className={`flex w-3 shrink-0 items-center justify-center font-normal ${NOTE}`}>{lead}</span>}
      <span className={`${mono ? 't-mono' : ROW_TEXT} min-w-0 truncate ${quiet ? NOTE : NAME}`}>{name}</span>
      <span className={`t-micro min-w-0 flex-1 truncate leading-normal ${NOTE}`}>{note}</span>
      {meta && <span className={`t-mono flex shrink-0 items-center gap-1.5 ${NOTE}`}>{meta}</span>}
    </>
  )
  const box = 't-control flex min-w-0 flex-1 items-center gap-2 self-stretch px-2 text-left'
  return (
    <div className={`group/row mx-1.5 flex min-h-[var(--control-h-sm)] items-center rounded-md transition-colors ${selected ? 'bg-gray-200/70 dark:bg-white/[0.08]' : onClick ? HOVER : ''}`} data-testid={testid} {...data}>
      {onClick ? (
        <button type="button" onClick={onClick} title={title} aria-expanded={expanded} aria-current={selected || undefined} data-panel-row="" className={`${box} rounded-md`} style={inset ? { paddingLeft: 8 + inset } : undefined}>{text}</button>
      ) : (
        <span title={title} className={box} style={inset ? { paddingLeft: 8 + inset } : undefined}>{text}</span>
      )}
      {actions && <span className="flex shrink-0 items-center pr-0.5">{actions}</span>}
    </div>
  )
}

/** Up and down walk through the rows of the box, as in any list. A field above
 *  them (`data-panel-search`) is the row before the first. */
export function walkRows(e: KeyboardEvent<HTMLElement>): void {
  const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
  if (!step || !(e.target instanceof HTMLElement) || !e.target.matches('[data-panel-row], [data-panel-search]')) return
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-panel-search], [data-panel-row]')].filter((r) => r.offsetParent !== null)
  const next = rows[rows.indexOf(e.target) + step]
  if (!next) return
  e.preventDefault()
  next.focus()
}

/** A part of the overview: its name, what it adds up to, its rows. The name
 *  folds it, and that is kept. */
export function PanelSectionBox({ section, title, brief, meta, actions, children, ...rest }: {
  section: PanelSection
  title: string
  /** What is worth knowing while it is folded. */
  brief?: ReactNode
  meta?: ReactNode
  actions?: ReactNode
  children: ReactNode
} & HTMLAttributes<HTMLElement> & Data) {
  const tr = useT()
  const folded = useSidePanelStore((s) => s.folded.includes(section))
  const toggle = useSidePanelStore((s) => s.toggleSection)
  return (
    <section {...rest} aria-label={title} className={`group/section ${folded ? 'pb-1.5' : 'pb-3'}`}>
      <div className="flex h-7 items-center gap-1 pl-3.5 pr-2" data-section-head={folded ? undefined : ''}>
        <button type="button" onClick={() => toggle(section)} aria-expanded={!folded} title={tr(folded ? 'panel.unfoldPart' : 'panel.foldPart', { part: title.toLowerCase() })} data-panel-row="" className="flex min-w-0 flex-1 items-center gap-1 self-stretch text-left">
          <span className={`t-control shrink-0 ${TITLE}`}>{title}</span>
          <ChevronDown size={ICON_SM} className={`shrink-0 ${NOTE} transition ${folded ? '-rotate-90' : 'opacity-0 group-focus-within/section:opacity-100 group-hover/section:opacity-100'}`} />
          {folded && brief && <span className="t-control flex min-w-0 flex-1 pl-1"><span className={`${ROW_TEXT} min-w-0 truncate ${NOTE}`}>{brief}</span></span>}
        </button>
        {meta && <span className={`t-mono flex shrink-0 items-center gap-1.5 pr-1.5 ${NOTE}`}>{meta}</span>}
        {actions}
      </div>
      {!folded && children}
    </section>
  )
}

/** What stands around an open sheet: the way back to the overview, or while
 *  that is beside it, the way to close the sheet, and a line under the head. */
export const SheetFrame = createContext<{ onBack?: () => void; onClose?: () => void; line?: ReactNode }>({})

/** The one line over a sheet: back, what it is, what can be done with it. */
export function SheetHead({ title, note, hint, onBack, backLabel, children }: {
  title: ReactNode
  note?: ReactNode
  /** The whole path or name, on hover. */
  hint?: string
  /** A step inside the sheet, before the way back out of it. */
  onBack?: () => void
  backLabel?: string
  children?: ReactNode
}) {
  const tr = useT()
  const frame = useContext(SheetFrame)
  const back = onBack ?? frame.onBack
  return (
    <>
    {/* As high as the head of the Code view beside it, built the same way, so
        the two hairlines are one. */}
    <div className={`flex shrink-0 items-center gap-1 border-b py-0.5 pr-2 before:h-[var(--control-h-sm)] ${back ? 'pl-1' : 'pl-2.5'} ${LINE}`}>
      {back && <PanelIconButton icon={ArrowLeft} label={(onBack && backLabel) || tr('panel.backToOverview')} onClick={back} data-testid="panel-back" />}
      {typeof title === 'string' ? (
        <span className="flex min-w-0 flex-1 items-baseline gap-2 pl-0.5" title={hint}>
          <span className={`t-control min-w-0 truncate py-1 ${TITLE}`}>{title}</span>
          {note && <span className={`t-micro min-w-0 flex-1 truncate ${NOTE}`}>{note}</span>}
        </span>
      ) : title}
      {children}
      {frame.onClose && <PanelIconButton icon={X} label={tr('common.close')} onClick={frame.onClose} data-testid="sheet-close" />}
    </div>
    {frame.line}
    </>
  )
}

/** A sheet with nothing in it yet: what will stand here, and how it gets there. */
export function PanelEmpty({ title, children, action, testid }: {
  title: string
  children?: ReactNode
  action?: ReactNode
  testid?: string
}) {
  return (
    <div data-testid={testid} className="flex flex-col items-start gap-1.5 px-3.5 py-4">
      <p className={`t-control py-0.5 ${NAME}`}>{title}</p>
      {children && <p className={`t-control max-w-[44ch] ${NOTE}`}><span className={ROW_TEXT}>{children}</span></p>}
      {action && <div className="mt-1.5">{action}</div>}
    </div>
  )
}
