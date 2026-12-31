/**
 * A picture the user asked for, a model that made no call, and what the chat
 * may say about it.
 *
 * PR 479 measured it with Qwen3-0.6B: the user declines a picture, says "Try
 * again.", and the model mostly answers in words. Twice in ten tries a call
 * came. The rest said "I'll try again", or that the picture "has been
 * successfully generated", with nothing made, and right after the No too.
 *
 * Three rules, for the agent loop and the plain chat:
 *  1. A retry of a call that made nothing is a clear order. If the model
 *     answers it in words, it gets one plain request with the call spelled
 *     out. If words come again, LU makes the declined call itself, and the
 *     user is asked as for every call.
 *  2. "It is ready" stands only where something was made. Otherwise the app
 *     says what is true and where to make the picture by hand.
 *  3. Nothing here decides what may be made: every call goes the usual way,
 *     through the permission, the checks and the approval.
 */
import { detectChatToolCapability, detectorReads, isMediaContinuation } from './chat-tool-intent'
import { isMediaTool, mediaCallSucceeded } from './media-result'
import { isStartedResult } from './background-tools'

export type MediaKind = 'image' | 'video'

interface CallLike { toolName: string; args?: Record<string, unknown>; status?: string; result?: string | null }
interface MessageLike {
  role: string
  content: string
  hidden?: boolean
  agentBlocks?: readonly { toolCall?: CallLike; toolCalls?: readonly CallLike[] }[]
}

export interface OpenMediaCall { kind: MediaKind; args: Record<string, unknown> }

const kindOf = (toolName: string): MediaKind => (toolName === 'video_generate' ? 'video' : 'image')
export const toolOf = (kind: MediaKind): string => (kind === 'video' ? 'video_generate' : 'image_generate')

/** This call put a picture or clip into the chat, or one is on its way in the background. */
const made = (c: CallLike) => (c.status === 'completed' || c.status === 'cached' || c.status === 'running')
  && (isStartedResult(c.result ?? '') || mediaCallSucceeded(c.toolName, c.result))

/**
 * The picture or clip this message asks for again: the last media call of the
 * chat, when it made nothing (declined or failed) and every message of the
 * user since, this one included, only pushes it on ("Try again.", "Nochmal").
 * `history` is the chat before this message, oldest first.
 */
export function openMediaCall(history: readonly MessageLike[], text: string): OpenMediaCall | null {
  if (!isMediaContinuation(text)) return null
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (m.role === 'user' && !m.hidden && !isMediaContinuation(m.content)) return null
    const calls = (m.agentBlocks ?? []).flatMap((b) => (b.toolCalls?.length ? b.toolCalls : b.toolCall ? [b.toolCall] : []))
    const last = calls.filter((c) => isMediaTool(c.toolName)).at(-1)
    if (last) return made(last) ? null : { kind: kindOf(last.toolName), args: { ...last.args } }
  }
  return null
}

/** "Once more" behind a picture that was made: a new one is asked for. "ok" and "yes" are not, they may just be glad. */
export function askedAgainKind(history: readonly MessageLike[], text: string): MediaKind | null {
  if (!isMediaContinuation(text) || !/\b(again|once\s+more|nochmals?|noch\s*(?:ein)?mal|erneut|redo|re-?generate|regenerier\w*)\b/i.test(text)) return null
  const last = [...history].reverse().find((m) => m.role === 'assistant')
  const call = (last?.agentBlocks ?? []).flatMap((b) => (b.toolCalls?.length ? b.toolCalls : b.toolCall ? [b.toolCall] : []))
    .filter((c) => isMediaTool(c.toolName)).at(-1)
  return call ? kindOf(call.toolName) : null
}

/** What the last message that named a picture or clip asked for: "Try again." is no description of a picture. */
export function lastMediaWish(history: readonly MessageLike[], text: string): string {
  if (!isMediaContinuation(text) || detectChatToolCapability(text)) return text
  const wish = [...history].reverse().find((m) => {
    const cap = m.role === 'user' && !m.hidden ? detectChatToolCapability(m.content) : null
    return cap === 'image' || cap === 'video'
  })
  return wish?.content ?? text
}

/** The message wants exactly the same again and changes nothing. Then LU may repeat the call as it was. */
export function wantsTheSameAgain(text: string): boolean {
  const rest = text.toLowerCase()
    .replace(/\b(please|pls|bitte|try|versuch\w*|probier\w*|it|es|that|das|this|do|mach\w*|once|more|one|time|now|jetzt|ok(ay)?|yes|ja|go|again|and|und|noch|ein|einmal|mal|nochmals?|erneut|wieder|redo|retry|re-?generate|regenerier\w*|the|image|picture|bild|video|clip|generate|generier\w*|render|make|create|erstell\w*)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
  return rest === '' && text.trim() !== ''
}

const NOUN_WORDS = '(?:images?|pictures?|photos?|pics?|illustrations?|drawings?|artworks?|renders?|renderings?|videos?|clips?|animations?|bild(?:er|es)?|fotos?|zeichnung(?:en)?|grafik(?:en)?)'
const NOUN = new RegExp(`\\b${NOUN_WORDS}\\b`, 'i')
const MADE_WORD = '(?:re-?)?(?:generated|created|made|rendered|produced|drawn|painted|completed|finished|saved|designed)'
const MADE_DE = '(?:erstellt|generiert|erzeugt|gerendert|gezeichnet|gemalt|gemacht|gespeichert|fertiggestellt)'
const SAYS_MADE = new RegExp([
  `\\b(?:has|have|was|were|is|are|been|'s|'ve|successfully|just)\\s+(?:now\\s+|just\\s+|all\\s+|been\\s+|successfully\\s+)*${MADE_WORD}\\b`,
  `\\b(?:I|we)(?:'ve|\\s+have)?\\s+(?:now\\s+|just\\s+|successfully\\s+)*${MADE_WORD}\\b`,
  '\\b(?:was|were|is|has\\s+been)\\s+(?:a\\s+)?success(?:ful|fully|\\b)',
  '\\b(?:is|are)\\s+(?:now\\s+|all\\s+)?(?:ready|done|complete|displayed|shown|attached|available|above|below)\\b',
  `\\bhere(?:'s|\\s+is|\\s+are)\\s+(?:your|the|an?|another|my)\\b[^.!?\\n]{0,60}\\b${NOUN_WORDS}\\b`,
  '\\bhere\\s+(?:it\\s+is|they\\s+are|you\\s+go)\\b',
  `\\b(?:is|are)\\s+(?:now\\s+|still\\s+|currently\\s+)*being\\s+${MADE_WORD}\\b`,
  '\\b(?:generating|creating|rendering|producing|drawing)\\b[^.!?\\n]{0,30}\\b(?:now|for you|the|your|an?)\\b',
  `\\b(?:wurde|wurden|ist|sind|habe|hab|haben)\\b[^.!?\\n]{0,60}\\b(?:${MADE_DE}|fertig|bereit)\\b`,
  `\\bhier\\s+(?:ist|sind|kommt|kommen)\\s+(?:dein|ihr|das|die|der|ein(?!\\s+paar))\\w*\\b[^.!?\\n]{0,60}\\b${NOUN_WORDS}\\b`,
  '\\bfertig,?\\s+dein',
  `\\b(?:wird|werden)\\b[^.!?\\n]{0,60}\\b${MADE_DE}\\b(?!\\s+(?:k(?:ö|oe)nn|soll|m(?:ü|ue)ss))`,
  '\\b(?:generiere|erstelle|erzeuge|rendere)\\b[^.!?\\n]{0,20}\\b(?:jetzt|gerade|nun|das|dein)\\b',
].join('|'), 'i')
/** "The request was processed successfully!": a claim without naming the picture. */
const CALL_DONE = /\b(?:request|call|tool|generation|anfrage|auftrag|aufruf)\b[^.!?\n]{0,60}\b(?:success(?:ful|fully|\b)|erfolgreich|completed|executed|processed|ausgef(?:ü|ue)hrt|abgeschlossen)\b/i
/** "A red lighthouse with a stormy sky has been created.": said of a thing, whatever it is called. */
const THING_DONE = new RegExp(`\\b(?:(?:has|have)\\s+(?:now\\s+|just\\s+|successfully\\s+)*been\\s+(?:successfully\\s+)?${MADE_WORD}|wurden?\\b[^.!?\\n]{0,60}\\b${MADE_DE})\\b`, 'i')
/** Says that it is not there, or asks: no claim. */
const SAYS_NOT = /\b(?:not|no|never|nothing|cannot|unable|unsuccessful\w*|couldn|fail\w*|declin\w*|reject\w*|cancel\w*|nicht|kein\w*|nichts|abgelehnt|fehlgeschlagen)\b|n't\b|\?["'”)]?\s*$/i
/** "Once the image is ready, I can animate it": only in front of the claim it is a condition. */
const CONDITION = /\b(?:once|if|when|before|after|until|would|should|could|wenn|falls|sobald|bevor|bis|soll\w*|k(?:ö|oe)nnte\w*)\b/i

/** Does this text tell the user that a picture or clip is made or being made? Read sentence by sentence, English and German. */
export function saysMediaIsMade(text: string): boolean {
  const t = (text || '').replace(/[‘’]/g, "'")
  // A picture address of its own, or the empty frame of one.
  if (/!\[[^\]]*\]\([^)]+\)|<\/?image>|\[image\]/i.test(t)) return true
  const claims = [CALL_DONE, THING_DONE, ...(NOUN.test(t) ? [SAYS_MADE] : [])]
  // "It was created, but it was not used": each half says its own thing.
  return t.split(/(?<=[.!?]["'”)]?)\s+|\n+|,?\s+(?:but|however|although|aber|obwohl|jedoch)\s+/i).some((s) => !SAYS_NOT.test(s)
    && claims.some((claim) => {
      const hit = claim.exec(s)
      return hit !== null && !CONDITION.test(s.slice(0, hit.index + hit[0].length))
    }))
}

/** Something the model wrote itself (SVG, ASCII art, a page) is a picture too, and it stands in the chat. */
const ownWork = (text: string) => /```|<svg/i.test(text)

/** The model answers a plain wish for a picture as if it had made one. Not its own drawing, not a description. */
export function pretendsMedia(text: string): boolean {
  return !ownWork(text) && saysMediaIsMade(text)
}

export type NothingMade = 'declined' | 'failed' | 'no-call'

const THING: Record<MediaKind, string> = { image: 'picture', video: 'clip' }

/** The app's own sentence in place of a claim: what happened, and the ways on. */
export function nothingMadeText(kind: MediaKind, why: NothingMade, reason?: string): string {
  const thing = THING[kind]
  const byHand = `or make it yourself in Create.`
  if (why === 'declined') return `No ${thing} was made, because you declined it. Say what to change, or "try again", ${byHand}`
  if (why === 'failed') return `That ${thing} did not come out${reason ? `: ${reason.trim()}` : '.'}\n\nSay "try again", ${byHand}`
  return `No ${thing} was made: the model answered without starting one. Say "try again", pick a larger model, ${byHand}`
}

/**
 * The closing text of a reply that made no picture. A claim is replaced, not
 * followed by a note: a note under "your image is ready" leaves both standing.
 */
export function honestMediaAnswer(text: string, kind: MediaKind, why: NothingMade, reason?: string): string {
  if (pretendsMedia(text)) return nothingMadeText(kind, why, reason)
  // A language the patterns do not read: the text stays, the truth stands under it.
  if (text.trim() && !ownWork(text) && !detectorReads(text)) return `${text.trim()}\n\n${nothingMadeText(kind, why, reason)}`
  return text
}

/** The same picture again: same tool, same words. Other values do not make it another one. */
export function samePicture(a: { toolName: string; args?: Record<string, unknown> }, b: { toolName: string; args?: Record<string, unknown> }): boolean {
  const words = (args?: Record<string, unknown>) => String(args?.prompt ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return a.toolName === b.toolName && words(a.args) === words(b.args)
}

/** One plain request after a retry that was answered in words. */
export function mediaCallSteer(call: OpenMediaCall): string {
  const { kind, args } = call
  return `No tool was called, so no ${THING[kind]} was made and none is being made. The user asked for it again, and that is a yes: ` +
    `call ${toolOf(kind)} now, with the changes the user named and otherwise as before: ${JSON.stringify(args)}. Do not answer in words first.`
}
