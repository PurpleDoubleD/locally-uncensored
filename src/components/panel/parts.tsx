import type { ComponentType, ReactNode, ButtonHTMLAttributes } from 'react'
import { ICON_SM } from '../ui/icon-size'

type Icon = ComponentType<{ size?: number | string; className?: string }>

/** A bare icon in a row of the panel. */
export function PanelIconButton({ icon: Icon, label, active, spin, className = '', ...rest }: {
  icon: Icon
  label: string
  active?: boolean
  spin?: boolean
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & { title?: string }) {
  return (
    <button
      type="button"
      title={rest.title ?? label}
      aria-label={label}
      {...rest}
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors disabled:opacity-40 disabled:pointer-events-none ${
        active
          ? 'text-gray-900 dark:text-gray-100 bg-gray-200/70 dark:bg-white/[0.08]'
          : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 hover:bg-gray-200/60 dark:hover:bg-white/[0.06]'
      } ${className}`}
    >
      <Icon size={ICON_SM} className={spin ? 'animate-spin' : ''} />
    </button>
  )
}

/** The one line of controls under the tabs of a view. */
export function PanelBar({ children, testid }: { children: ReactNode; testid?: string }) {
  return (
    <div data-testid={testid} className="flex min-h-8 shrink-0 items-center gap-1 border-b border-gray-200 px-2 dark:border-white/[0.06]">
      {children}
    </div>
  )
}

/** A view with nothing in it yet: what will stand here, and how it gets there. */
export function PanelEmpty({ icon: Icon, title, children, action, testid }: {
  icon: Icon
  title: string
  children?: ReactNode
  action?: ReactNode
  testid?: string
}) {
  return (
    <div data-testid={testid} className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-6 pb-10 text-center">
      <Icon size={28} className="mb-1 text-gray-400 dark:text-gray-500" />
      <p className="t-control text-gray-800 dark:text-gray-200">{title}</p>
      {children && <p className="t-micro max-w-[34ch] leading-relaxed text-gray-500 dark:text-gray-400">{children}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

/** The name over a group of rows. */
export function PanelHeading({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex min-h-7 items-center gap-2 pl-3 pr-1.5 pt-1">
      <span className="t-micro min-w-0 flex-1 truncate font-medium text-gray-500 dark:text-gray-400">{children}</span>
      {right}
    </div>
  )
}

/** The last part of a path, whatever its separator. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** The folder in front of it, shortened to its last two parts. */
export function parentLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  parts.pop()
  return parts.slice(-2).join('/')
}
