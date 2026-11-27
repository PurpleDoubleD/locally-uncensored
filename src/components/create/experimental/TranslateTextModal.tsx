import { useState } from 'react'
import { Modal } from '../../ui/Modal'
import { ModalActions, ModalButton } from '../../ui/ModalActions'
import { Select, type SelectOption } from '../ui/Select'
import { LANGUAGE_MAX, TRANSLATE_LANGUAGES, cleanLanguage } from '../../../lib/translate-text'

const OTHER = '__other'

const FIELD =
  'w-full h-[var(--control-h-md)] px-2.5 rounded-[var(--radius-control)] bg-white/[0.04] border border-white/[0.08] focus:border-white/20 outline-none t-control text-gray-100'

/**
 * W47 (3.1.4): the language for "Translate text". Continue opens Edit with the
 * picture and a ready prompt; nothing runs before the user presses Create.
 */
export function TranslateTextModal({ open, onClose, onContinue }: {
  open: boolean
  onClose: () => void
  onContinue: (language: string) => void
}) {
  const [pick, setPick] = useState<string>(TRANSLATE_LANGUAGES[0])
  const [typed, setTyped] = useState('')
  const language = pick === OTHER ? cleanLanguage(typed) : pick
  const options: SelectOption[] = [
    ...TRANSLATE_LANGUAGES.map((l) => ({ value: l, label: l })),
    { value: OTHER, label: 'Another language…' },
  ]
  const go = () => { if (language) onContinue(language) }
  return (
    <Modal open={open} onClose={onClose} title="Translate the text in this picture" maxWidth="max-w-md">
      <div className="flex flex-col gap-3" data-testid="translate-text">
        <p className="t-body text-gray-500">
          Opens Edit with this picture and a prompt that asks for the translation. Pick an edit model that can write text, such as Qwen Image Edit, then press Create.
        </p>
        <Select ariaLabel="Translate into" options={options} value={pick} onChange={setPick} searchable />
        {pick === OTHER && (
          <input
            autoFocus
            value={typed}
            maxLength={LANGUAGE_MAX}
            placeholder="Language"
            aria-label="Language"
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') go() }}
            className={FIELD}
          />
        )}
        <ModalActions>
          <ModalButton variant="quiet" onClick={onClose}>Cancel</ModalButton>
          <ModalButton variant="primary" onClick={go} disabled={!language}>Open in Edit</ModalButton>
        </ModalActions>
      </div>
    </Modal>
  )
}
