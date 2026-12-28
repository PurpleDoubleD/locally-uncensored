import type { ReactNode } from 'react'
import { SettingRow, SettingSwitch } from './SettingRow'

/**
 * Der Zeilenschalter der Einstellungen. Er stand als lokale Funktion in
 * `SettingsPage.tsx` und wird von vielen Dateien gebraucht, also hier einmal.
 * Since 3.1.9 it is a settings line like every other (SettingRow.tsx).
 */
/** The label of a settings row, shared with rows that are not a switch. */
export const ROW_LABEL = 't-body text-gray-700 dark:text-gray-300'

export function InlineToggle({ label, enabled, onChange, icon, after, hint, title, disabled, testId }: {
  label: string
  enabled: boolean
  onChange: () => void
  icon?: ReactNode
  after?: ReactNode
  /** One or two sentences under the label. */
  hint?: ReactNode
  title?: string
  disabled?: boolean
  testId?: string
}) {
  return (
    <SettingRow label={label} icon={icon} after={after} hint={hint} title={title}>
      <SettingSwitch label={label} on={enabled} onChange={onChange} disabled={disabled} testId={testId} />
    </SettingRow>
  )
}
