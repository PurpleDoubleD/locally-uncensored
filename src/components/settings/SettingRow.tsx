import { useState, type ReactNode } from 'react'

/**
 * The building blocks of a settings page (3.1.9). Appearance is the model:
 * name and hint on the left, one control on the right, a hairline under it.
 * Every page is made of these, so no page needs boxes or its own switch.
 */

export function SettingRow({ label, hint, after, icon, title, htmlFor, testId, below, children }: {
  label: ReactNode
  hint?: ReactNode
  /** Beside the label: a Beta mark, a help mark. */
  after?: ReactNode
  icon?: ReactNode
  title?: string
  htmlFor?: string
  testId?: string
  /** Full width under the line, still part of this setting. */
  below?: ReactNode
  children?: ReactNode
}) {
  const Label = htmlFor ? 'label' : 'span'
  const row = (
    <div className={below ? 'flex items-center justify-between gap-5' : 'set-row'} data-testid={below ? undefined : testId}>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          {icon}
          <Label {...(htmlFor ? { htmlFor } : {})} title={title} className="t-body text-gray-700 dark:text-gray-300">{label}</Label>
          {after}
        </div>
        {hint && <div className="t-micro text-gray-500 max-w-[58ch]">{hint}</div>}
      </div>
      {children && <div className="shrink-0 flex items-center gap-2 max-w-[62%]">{children}</div>}
    </div>
  )
  if (!below) return row
  return <div className="set-block" data-testid={testId}>{row}<div className="pt-2">{below}</div></div>
}

export function SettingSwitch({ label, on, onChange, disabled, testId }: { label: string; on: boolean; onChange: () => void; disabled?: boolean; testId?: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={onChange} disabled={disabled} data-testid={testId} className="set-switch">
      <span />
    </button>
  )
}

/**
 * One of a few. `value` null means the choice is mixed: nothing is marked.
 * The chosen one carries the accent, an action never does (D-S30).
 */
export function Segmented<T extends string>({ label, value, options, onPick, disabled }: {
  label: string
  value: T | null
  options: readonly { value: T; label: ReactNode; testId?: string; lang?: string }[]
  onPick: (v: T) => void
  disabled?: boolean
}) {
  return (
    <div className="flex flex-wrap justify-end gap-1" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          lang={o.lang}
          aria-checked={value === o.value}
          data-testid={o.testId}
          disabled={disabled}
          onClick={() => onPick(o.value)}
          className={`inline-flex items-center gap-1 px-2.5 py-[7px] rounded-md t-control whitespace-nowrap transition-colors disabled:opacity-50 ${
            value === o.value ? 'bg-lu-accent-soft ring-1 ring-lu-accent-edge dark:ring-lu-accent text-gray-900 dark:text-white' : 'text-gray-500 hover:text-gray-800 dark:hover:text-gray-200'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** A small heading inside a page, for the lines that follow it. */
export function SettingsSubhead({ children }: { children: ReactNode }) {
  return <h3 className="t-micro font-medium text-gray-500 pt-5 pb-1">{children}</h3>
}

/** Rarely needed settings behind one line. Closed until it is pressed. */
export function MoreSettings({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" data-settings-more="" aria-expanded={open} onClick={() => setOpen(!open)} className="block py-2.5 t-control text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 transition-colors">
        {open ? `Hide ${label}` : `Show ${label}`}
      </button>
      {open && children}
    </>
  )
}
