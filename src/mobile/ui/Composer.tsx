import { isValidElement, useEffect, useLayoutEffect, useRef, type ReactElement, type ReactNode } from 'react'
import { ArrowUp, Mic, Paperclip, SlidersHorizontal, Square } from 'lucide-react'
import { haptic } from '../platform/haptics'
import { cx, riskProps, testProps, type Risk, type Testable } from './common'
import { Icon } from './Icon'
import { installRoom } from './room'

export interface ComposerProps extends Testable {
  value: string
  onChange: (value: string) => void
  /** Accessible name of the text field, default "Message". */
  label?: string
  placeholder?: string
  onSend: () => void
  /** A run is going: the shared slot shows Stop. */
  running?: boolean
  onStop?: () => void
  /** With an empty field the shared slot shows the microphone. Leave it out and the slot shows a disabled Send. */
  onDictate?: () => void
  /** Something other than text makes the message sendable (an attachment). */
  hasAttachment?: boolean
  /** Send is not possible right now, with the reason for the accessible name ("No internet"). */
  sendBlocked?: string
  /** Name of the send button, default "Send". Create uses "Create". */
  sendLabel?: string
  /** What sending costs, written as data-m-risk on the send button ("paid" while a cloud model is chosen). */
  risk?: Risk
  /** The mark of the microphone. The chat sets "paid" always: it records, and with LU Cloud the recording costs credits. */
  micRisk?: Risk
  /**
   * Warnings above the field, nothing else (prompt v2, 14.11.2026): the state of the chat is in the summary of
   * the settings button, a warning that wants a tap now (context full, Agent without tools) stands here.
   * Folded away while the keyboard is open and the screen is short (ui/room.ts).
   */
  status?: ReactNode
  /** Attachment chips between status and field. */
  attachments?: ReactNode
  /**
   * The ONE settings button under the field (prompt v2): the icon and a short grey summary of the state ("Gemma 3
   * 4B · Agent · 2 docs"). The whole width left of Attach and Send is its target. It opens the sheet with
   * everything else: model, mode, tools.
   */
  tune?: ComposerTune
  /** Attach, next to Send: the values, or an own IconButton (a page that marks it with a risk in its own source). Left out: no attach button. */
  attach?: ComposerAttach | ReactElement
  /** Takes the place of the send slot while nothing runs (Create: the button with the price). */
  action?: ReactNode
  /** Cloud mode paints the border in cloud violet. */
  cloud?: boolean
  /** Shown instead of the text field (the dictation meter). */
  replaceField?: ReactNode
  /**
   * A dictation is going. The slot stays the microphone until its text is in the field, also when the field
   * already held text: Send never takes its place while a tap may still be meant for the microphone. While the
   * take is written down the microphone is busy and takes no tap (mobile round 48).
   */
  dictation?: 'recording' | 'transcribing'
  /**
   * The microphone knows a press and its end (voice over remote, GitHub #212): hold to talk, let go to send, a
   * short tap for hands free. With it the microphone takes no click; Enter or Space on it counts as a tap.
   */
  micHold?: ComposerMicHold
  disabled?: boolean
  /** Prefix for the data-testids of the parts, default "m-chat": m-chat-input, m-chat-send, m-chat-stop, m-chat-mic. */
  idPrefix?: string
}

export interface ComposerTune {
  /** The short state, grey. A <b> around the first part (the model) draws it in the text colour. */
  summary: ReactNode
  /** Accessible name: what the button opens and the state in words ("Chat settings: Gemma 3 4B, Agent"). */
  label: string
  onPress: () => void
  /** Something differs from the default: a small dot next to the icon. */
  changed?: boolean
  /** Where the chat runs, as data-m-place (the acceptance flows read it, a cloud chat costs credits). */
  place?: 'local' | 'cloud'
  /** A short figure at the end of the button that is never cut off (the LU Cloud credits left, 3.1.7). */
  trail?: ReactNode
  /** 'warn' draws the trail in the warning colour. */
  trailTone?: 'default' | 'warn'
  disabled?: boolean
  testid?: string
  el?: string
}

export interface ComposerMicHold {
  onDown: () => void
  onUp: () => void
  /** Accessible name of the microphone. */
  label?: string
}

export interface ComposerAttach {
  label: string
  onPress: () => void
  disabled?: boolean
  risk?: Risk
  testid?: string
  el?: string
}

/** Pure: the summary of the settings button, the parts that are there joined by a middle dot. */
export function tuneSummary(parts: ReadonlyArray<string | null | undefined | false>): string {
  return parts.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).join(' · ')
}

/** The settings button of the composer: icon, dot when something differs, summary. */
export function ComposerTuneButton(props: ComposerTune) {
  const { summary, label, onPress, changed, disabled, testid, el, place, trail, trailTone } = props
  return (
    <button type="button" className="m-composer-tune" aria-label={label} disabled={disabled} data-m-place={place} {...testProps({ testid, el })} onClick={onPress}>
      <Icon icon={SlidersHorizontal} />
      {changed ? <i className="m-composer-tune-dot" aria-hidden="true" data-testid={testid ? `${testid}-changed` : undefined} /> : null}
      <span className="m-composer-tune-text">{summary}</span>
      {trail ? (
        <span className="m-composer-tune-trail" data-m-tone={trailTone === 'warn' ? 'warn' : undefined} data-testid={testid ? `${testid}-credits` : undefined}>
          {trail}
        </span>
      ) : null}
    </button>
  )
}

/**
 * Send and Stop keep the focus in the field (A17, found in the Android
 * emulator against a real desktop): pressing them used to move the focus,
 * the keyboard closed under the finger, the page grew by its height, and the
 * first tap only closed the keyboard. The click itself is not touched.
 */
export function keepFocus(event: { preventDefault: () => void }): void {
  event.preventDefault()
}

/**
 * The handlers of a microphone that knows press and release. The pointer is captured, so a finger that slides off
 * the button while talking still ends the take where it lifts. A click without a pointer (Enter, Space, a screen
 * reader) is a tap. The context menu of a long press is not opened.
 */
/** The microphones a finger is on. On the element, not in the handlers: the composer paints again while a take runs. */
const pressedMics = new WeakSet<Element>()

export function micHoldHandlers(hold: ComposerMicHold) {
  const release = (target: Element) => {
    if (!pressedMics.has(target)) return
    pressedMics.delete(target)
    hold.onUp()
  }
  return {
    onPointerDown: (event: { pointerId: number; button: number; currentTarget: Element; preventDefault: () => void }) => {
      if (event.button !== 0) return
      event.preventDefault()
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId)
      } catch {
        /* a WebView without capture: the release still arrives on the button */
      }
      pressedMics.add(event.currentTarget)
      haptic('light')
      hold.onDown()
    },
    onPointerUp: (event: { currentTarget: Element }) => release(event.currentTarget),
    onPointerCancel: (event: { currentTarget: Element }) => release(event.currentTarget),
    onContextMenu: (event: { preventDefault: () => void }) => event.preventDefault(),
    onClick: (event: { detail: number }) => {
      // detail 0: the keyboard or a screen reader pressed it, no pointer came first.
      if (event.detail !== 0) return
      hold.onDown()
      hold.onUp()
    },
  }
}

export type ComposerSlot = 'stop' | 'send' | 'mic'

/** Pure: what the shared slot shows. Empty field: microphone. Text or attachment: Send. Running: Stop. */
export function composerSlot(input: { running?: boolean; text: string; hasAttachment?: boolean; canDictate: boolean; dictation?: 'recording' | 'transcribing' }): ComposerSlot {
  if (input.running) return 'stop'
  if (input.dictation && input.canDictate) return 'mic'
  if (input.text.trim().length > 0 || input.hasAttachment) return 'send'
  return input.canDictate ? 'mic' : 'send'
}

/**
 * The input of C2, R4, C9 and K1: status row, text field, control row with
 * one shared slot for Dictate, Send and Stop. The slot never changes size.
 * With the phone on its side the status row moves into the control row and
 * the field keeps to one or two lines, so the whole input takes at most a
 * third of the height. Where the keyboard leaves very little room (a phone
 * on its side, the largest text) the input is one row: field and Send, so
 * Send is never under the keyboard (ui/room.ts).
 */
export function Composer(props: ComposerProps) {
  const { value, onChange, label = 'Message', placeholder, onSend, running, onStop, onDictate, hasAttachment, sendBlocked, sendLabel = 'Send', status, attachments, tune, attach, action, cloud, replaceField, disabled, idPrefix = 'm-chat', risk, micRisk, dictation, micHold } = props
  const ref = useRef<HTMLTextAreaElement>(null)
  const slot = composerSlot({ running, text: value, hasAttachment, canDictate: !!onDictate || !!micHold, dictation })
  const canSend = value.trim().length > 0 || !!hasAttachment

  useEffect(installRoom, [])

  useLayoutEffect(() => {
    // Grow with the text up to the max-height from the stylesheet (6 lines), then scroll.
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [value])

  return (
    <div className="m-composer-wrap" {...testProps(props)}>
      <div className={cx('m-composer', cloud && 'm-composer--cloud')}>
        {status || attachments ? (
          // One box for both rows: on its side the phone puts it into the control row (styles/components.css).
          <div className="m-composer-top">
            {status ? <div className="m-composer-status m-composer-status--chips">{status}</div> : null}
            {attachments ? <div className="m-composer-status">{attachments}</div> : null}
          </div>
        ) : null}
        {replaceField ?? (
          <textarea
            ref={ref}
            rows={1}
            value={value}
            placeholder={placeholder ?? label}
            aria-label={label}
            disabled={disabled}
            data-testid={`${idPrefix}-input`}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
        <div className="m-composer-row">
          {tune ? <ComposerTuneButton {...tune} /> : <span className="m-composer-spacer" />}
          {isValidElement(attach) ? (
            attach
          ) : attach ? (
            <button
              type="button"
              className="m-ib m-composer-attach"
              aria-label={attach.label}
              disabled={attach.disabled}
              {...testProps(attach)}
              {...riskProps(attach.risk)}
              onClick={attach.onPress}
            >
              <Icon icon={Paperclip} />
            </button>
          ) : null}
          {/* One element per face of the slot (key): a tap that went down on the microphone and comes up after the
              text landed never completes on Send, the browser sends no click to an element the finger did not press
              (mobile round 48). */}
          {action && !running ? (
            action
          ) : slot === 'stop' ? (
            <button
              key="stop"
              type="button"
              className="m-send m-send--stop"
              aria-label="Stop"
              data-testid={`${idPrefix}-stop`}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => {
                haptic('light')
                onStop?.()
              }}
            >
              <Icon icon={Square} small />
            </button>
          ) : slot === 'mic' ? (
            <button
              key="mic"
              type="button"
              className="m-send m-send--mic"
              aria-label={micHold?.label ?? 'Dictate'}
              aria-busy={dictation === 'transcribing' || undefined}
              disabled={disabled || dictation === 'transcribing'}
              data-testid={`${idPrefix}-mic`}
              data-m-dictation={dictation}
              {...riskProps(micRisk)}
              {...(micHold ? micHoldHandlers(micHold) : { onClick: onDictate })}
            >
              <Icon icon={Mic} />
            </button>
          ) : (
            <button
              key="send"
              type="button"
              className="m-send"
              aria-label={sendBlocked ? `${sendLabel}, ${sendBlocked}` : sendLabel}
              disabled={disabled || !canSend || !!sendBlocked}
              data-testid={`${idPrefix}-send`}
              {...riskProps(risk)}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => {
                haptic('light')
                onSend()
              }}
            >
              <Icon icon={ArrowUp} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
