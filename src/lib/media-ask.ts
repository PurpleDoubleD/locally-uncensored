// What the user asked for, set against what the chat model sent for
// image_generate and video_generate (A201, Discord 30.12.2026).
//
// Small models know what was asked and still send it wrong: the LoRA in
// `model`, its strength as `settings.strength`, a LoRA list of [0.8], steps
// nobody named, "none" in every field left over. The user's own words are at
// hand, so the call is put right against them before anything is refused:
//
//  - what the user named (a LoRA file with its strength, a step count, CFG,
//    a seed, a size in pixels, a ratio) is what runs,
//  - a value the call makes up is left out, and Create's counts instead,
//  - a value that cannot be read is left out when nobody asked for it.
//
// Only plain signs are read: file names and numbers with their unit. A size
// or a strength the model chose from words ("tall", "a little") stays.
// Pure: no store, no I/O. The prompt itself is never touched.

import { detectorReads } from './chat-tool-intent'
import { loraFileStem } from './mac-tool-loras'
import { defaultLoraStrength } from './lora-strength'

export interface MediaAsk {
  /** The user's message this turn answers. */
  text: string
  /** Everything the user wrote in this chat, that message included. */
  all: string
  /** The message asks for one picture or clip, not for several. */
  single: boolean
}

/** The user's words of a chat, as the media tools read them: what was typed,
 *  not the text of an attached file, plus the persona the user gave the chat. */
export function mediaAskOf(
  conv: { systemPrompt?: string; messages: readonly { role: string; content: string; displayContent?: string; hidden?: boolean }[] } | undefined,
  text: string,
  single: boolean,
): MediaAsk {
  const typed = (conv?.messages ?? []).filter((m) => m.role === 'user' && !m.hidden).map((m) => m.displayContent ?? m.content)
  return { text, all: [conv?.systemPrompt ?? '', ...typed, text].join('\n'), single }
}

const num = (s: string) => Number(s.replace(',', '.'))
const FILE = /(?:["`“”„«»]|(?<!\p{L})')?((?:[\w.()+-]+[\\/])*[\w.()+-][\w .()+-]*?\.safetensors)\b/giu
/** "x.safetensors" at strength 0.8, (0.8), @ 0.8, :0.8, in the languages the
 *  reports come in. Read from right behind the name. */
const STRENGTH_AFTER = /^["'`”“»]?\s*(?:[(:=@x×]\s*(-?\d+(?:[.,]\d+)?)|[^.!?\n\d]{0,24}?(?:strength|weight|st[äa]rke|gewicht|si[lł][^\s\d]*|fuerza|force|peso|at|mit|with|=)\s*(?:of\s*|von\s*|[:=]\s*)?(-?\d+(?:[.,]\d+)?))/i
const NOT_WANTED = /\b(?:no|not|without|don'?t|do not|remove|instead of|except|ohne|nicht|kein\w*|statt|sin|sans|senza|bez|nie|zonder)\b[^.!?\n]{0,24}$/i

/** The one number the pattern finds, or null when there is none or several. */
function only(text: string, pattern: RegExp): number | null {
  const found = new Set([...text.matchAll(pattern)].map((m) => num(m[1] ?? m[2])).filter(Number.isFinite))
  return found.size === 1 ? [...found][0] : null
}

export interface NamedLora { name: string; strength?: number }

/** The LoRA files the text names, each with the strength written next to it. */
export function lorasNamedIn(text: string): NamedLora[] {
  const files = [...text.matchAll(FILE)].map((m) => {
    // The name may hold spaces, so a sentence can run into it: the file name
    // starts behind the last opening quote, or is the last word.
    const quoted = /["'`“„«]/.test(m[0][0])
    const name = quoted ? m[1].trim() : m[1].split(/\s+/).pop()!
    const end = m.index + m[0].length
    return { name, start: end - name.length, end }
  })
  return files.flatMap((f, i) => {
    const before = text.slice(i ? files[i - 1].end : 0, f.start)
    if (NOT_WANTED.test(before)) return []
    const after = text.slice(f.end, files[i + 1]?.start ?? text.length)
    const hit = STRENGTH_AFTER.exec(after)
    const value = hit ? num(hit[1] ?? hit[2]) : NaN
    return [{ name: f.name, ...(Number.isFinite(value) && Math.abs(value) <= 20 ? { strength: value } : {}) }]
  })
}

const STEPS = /\b(\d{1,3})\s*(?:sampling[- ]?|inference[- ]?)?(?:steps?|schritte?n?|krok\w*|pasos|étapes|passi|stappen|шаг\w*)|\b(?:steps?|schritte?)\s*(?:[:=]|of|auf|to)?\s*(\d{1,3})\b/gi
const CFG = /\b(?:cfg|guidance)(?:[ _-]?scale)?\s*(?:[:=]|of|auf|to|von)?\s*(-?\d+(?:[.,]\d+)?)/gi
const SEED = /\bseed\s*(?:[:=]|of|auf|to|von)?\s*(\d{1,18})\b/gi
const SIZE = /\b(\d{2,4})\s*(?:x|×|\*|by|mal)\s*(\d{2,4})\b/gi
const RATIO = /\b(\d{1,2})\s*:\s*(\d{1,2})\b(?!\s*(?:am|pm|uhr|h)\b)/gi

export interface Named {
  loras: NamedLora[]
  steps: number | null
  cfg: number | null
  seed: number | null
  size: { width: number; height: number } | null
  aspectRatio: string | null
}

export function namedIn(text: string): Named {
  const sizes = new Set([...text.matchAll(SIZE)].map((m) => `${m[1]}x${m[2]}`))
  const [w, h] = sizes.size === 1 ? [...sizes][0].split('x').map(Number) : [0, 0]
  const ratios = new Set([...text.matchAll(RATIO)].map((m) => `${Number(m[1])}:${Number(m[2])}`))
  const ratio = ratios.size === 1 ? [...ratios][0] : null
  return {
    loras: lorasNamedIn(text),
    steps: only(text, STEPS),
    cfg: only(text, CFG),
    seed: only(text, SEED),
    size: w >= 64 && h >= 64 && w <= 4096 && h <= 4096 ? { width: w, height: h } : null,
    aspectRatio: ratio && /^(?:1:1|16:9|9:16|4:3|3:4|3:2|2:3|21:9|9:21|5:4|4:5|2:1|1:2)$/.test(ratio) ? ratio : null,
  }
}

/** "none", "" and their like: a field the model filled because it was there. */
const NOTHING = /^\s*(?:attachment n|none|null|undefined|n\/?a|nil|no[ _-]\w+|not (?:set|specified|provided)|unspecified|default|auto(?:matic)?|string|)\s*$/i

/** Which words in the user's text make a value the user's own. */
const TOPIC: Record<string, RegExp> = {
  steps: /step|schritt|krok|paso|étape|passi|stappen|шаг|quality|qualität|detail|schnell|fast|quick/i,
  cfg: /cfg|guidance|prompt strength/i,
  // Not "again": after a declined call that is all the message says, and the
  // model makes up a seed so that its call is not the same one.
  seed: /seed|same|gleich/i,
  sampler: /sampler|euler|dpm|ddim|lcm|uni_?pc|heun|res_/i,
  scheduler: /scheduler|karras|exponential|simple|normal|beta|sgm/i,
  vae: /vae/i,
}

/** Words that say something about the shape or the size of a picture. */
const SHAPE = /tall|wide|wider|narrow|portrait|landscape|square|vertical|horizontal|upright|format|aspect|ratio|size|resolution|pixel|\bpx\b|\b[248]k\b|\bhd\b|\d{3,4}p\b|big|large|small|tiny|huge|banner|poster|wallpaper|background|cover|header|thumbnail|icon|avatar|logo|sticker|panorama|cinema|phone|mobile|desktop|screen|story|stories|reel|tiktok|instagram|youtube|full[- ]?(?:body|length)|head to toe|hoch|quer|breit|schmal|quadrat|gro(?:ß|ss)|klein|aufl(?:ö|oe)sung|hintergrund|titelbild|ganzk(?:ö|oe)rper|handy|bildschirm/i

const KEYS: Record<string, string> = {
  guidance: 'cfg', guidancescale: 'cfg', cfgscale: 'cfg', samplername: 'sampler', numsteps: 'steps', numinferencesteps: 'steps',
  samplingsteps: 'steps', aspect: 'aspectRatio', ratio: 'aspectRatio', aspectratio: 'aspectRatio', loras: 'lora', loraname: 'lora',
  lorastrength: 'loraStrength', lorastrengths: 'loraStrength', loraweight: 'loraStrength', negativeprompt: 'negativePrompt',
  strength: 'loraStrength', weight: 'loraStrength', steps: 'steps', cfg: 'cfg', seed: 'seed', width: 'width', height: 'height',
  sampler: 'sampler', scheduler: 'scheduler', vae: 'vae', denoise: 'denoise', lora: 'lora',
  seconds: 'seconds', duration: 'seconds', frames: 'frames', fps: 'fps',
}

/** Every string and number of a call, for the question whether a name occurs. */
function textOf(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join('\n')
  return value && typeof value === 'object' ? Object.entries(value).map(([k, v]) => `${k}\n${textOf(v)}`).join('\n') : ''
}

/** LoRA names as sent, each with a strength glued to it: "ink.safetensors:0.3". */
const sentLoras = (v: unknown): NamedLora[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : [])
  .filter((x): x is string => typeof x === 'string' && !NOTHING.test(x) && Number.isNaN(num(x.trim())))
  .map((x) => {
    const glued = /^(.*?\S)\s*[:@=(]\s*(-?\d+(?:\.\d+)?)\)?\s*$/.exec(x)
    return glued ? { name: glued[1].trim(), strength: num(glued[2]) } : { name: x.trim() }
  })
const numbers = (v: unknown): number[] => (Array.isArray(v) ? v : v == null ? [] : [v]).map((x) => (typeof x === 'string' ? num(x) : x))
  .filter((x): x is number => typeof x === 'number' && Number.isFinite(x))

/** Words every request for a picture holds, so they name no file. */
const ANY_MODEL = /^(?:images?|pictures?|photos?|videos?|clips?|models?|loras?|checkpoints?|safe|tensors?|safetensors)$/i

/** A word of the name stands in the text: "flux" for flux1-dev.safetensors. */
function mentioned(name: string, text: string): boolean {
  const low = text.toLowerCase()
  if (low.includes(loraFileStem(name))) return true
  return name.toLowerCase().replace(/\.\w{2,11}$/, '').split(/[^\p{L}\p{N}]+/u).map((t) => t.replace(/\d+$/, '')).filter((t) => t.length > 2 && !ANY_MODEL.test(t)).some((t) => low.includes(t))
}

/**
 * The keys of a call as the tool knows them, `settings` unfolded. A key with
 * another spelling or with rubbish around it ("steps}: 30}[") is read as the
 * one it means; a flat argument wins over the same key in `settings`. What
 * names no key of the tool comes back in `unknown`.
 */
export function flatMediaArgs(args: Record<string, unknown>): { args: Record<string, unknown>; unknown: string[] } {
  const out: Record<string, unknown> = {}
  const unknown: string[] = []
  let settings = args.settings
  if (typeof settings === 'string') {
    try { settings = JSON.parse(settings) } catch { settings = undefined }
  }
  if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
    for (const [k, v] of Object.entries(settings)) {
      const letters = k.toLowerCase().replace(/[^a-z]/g, '')
      const key = KEYS[letters] ?? (k in args || KNOWN.has(k) ? k : undefined)
      if (!key) { if (!(typeof v === 'string' && NOTHING.test(v))) unknown.push(k.replace(/[^\w -]/g, '').slice(0, 24)); continue }
      if (out[key] === undefined) out[key] = v
    }
  }
  for (const [k, v] of Object.entries(args)) {
    if (k !== 'settings' && v !== undefined && v !== null) out[KNOWN.has(k) ? k : KEYS[k.toLowerCase().replace(/[^a-z]/g, '')] ?? k] = v
  }
  return { args: out, unknown: unknown.filter(Boolean) }
}

const KNOWN = new Set(['prompt', 'description', 'model', 'character', 'inputImage', 'input_image', 'image', 'denoise', 'batchSize', 'batch_size', 'clipSkip', 'motionBucketId', ...Object.values(KEYS)])
const NUMERIC = ['steps', 'cfg', 'seed', 'width', 'height', 'denoise', 'seconds', 'frames', 'fps'] as const

/**
 * The call put right against the user's words. Without them (a workflow, a
 * job of the phone) only what cannot be meant is cleaned: filler words and
 * misspelt keys.
 */
export function groundMediaArgs(raw: Record<string, unknown>, ask?: MediaAsk): { args: Record<string, unknown>; unknown: string[] } {
  const { args: a, unknown } = flatMediaArgs(raw)
  for (const k of Object.keys(a)) {
    if (k !== 'prompt' && k !== 'description' && k !== 'negativePrompt' && typeof a[k] === 'string' && NOTHING.test(a[k])) delete a[k]
  }
  for (const k of NUMERIC) {
    if (typeof a[k] !== 'string') continue
    const n = num(a[k].trim())
    if (Number.isFinite(n)) a[k] = n
  }
  if (!ask) return { args: a, unknown }

  const asked = namedIn(ask.text)
  const everything = textOf(raw).toLowerCase()
  // "detail" in fine_detail_xl.safetensors is no wish for more steps.
  const wish = ask.text.replace(FILE, ' ')

  // LoRAs. The call's own list counts as far as the user named the files.
  const known = lorasNamedIn(ask.all)
  const sent = sentLoras(a.lora)
  const own = sent.map((l) => l.name).filter((n) => mentioned(n, ask.all))
  // Files named in this very message are the list, whatever the call made of
  // them. Else the call's, or what of the chat left a trace in the call:
  // after a declined call the message is only "Try again.".
  const named = asked.loras.filter((l) => !isTheModel(l.name, ask.text)).map((l) => l.name)
  const earlier = known.filter((l) => !isTheModel(l.name, ask.all)).map((l) => l.name)
  const listed = ask.single && named.length > 0
    ? named
    : own.length > 0
      ? own.map((n) => known.find((l) => loraFileStem(l.name) === loraFileStem(n))?.name ?? n)
      : [...named, ...earlier].filter((n) => everything.includes(loraFileStem(n)))
  const strengths = numbers(a.loraStrength)
  delete a.lora
  delete a.loraStrength
  if (listed.length > 0) {
    const unique = [...new Set(listed)]
    const each = unique.map((n, i) => asked.loras.find((l) => loraFileStem(l.name) === loraFileStem(n))?.strength
      ?? sent.find((l) => loraFileStem(l.name) === loraFileStem(n))?.strength
      ?? (strengths.length === 1 ? strengths[0] : strengths[i])
      ?? known.find((l) => loraFileStem(l.name) === loraFileStem(n))?.strength)
    a.lora = unique
    if (each.some((s) => s !== undefined)) a.loraStrength = each.map((s, i) => s ?? defaultLoraStrength(unique[i]))
  }

  // A model or a character nobody named is made up, and so is a LoRA there.
  const loraStems = [...known, ...asked.loras].filter((l) => !isTheModel(l.name, ask.all)).map((l) => loraFileStem(l.name))
  const partOfLora = (v: string) => loraStems.some((l) => !l.startsWith('char_') && (l.includes(loraFileStem(v)) || loraFileStem(v).includes(l)))
  if (typeof a.model === 'string' && (partOfLora(a.model) || !Number.isNaN(num(a.model)) || !mentioned(a.model, ask.all))) delete a.model
  // Qwen3.5 repeats the LoRA there too, whole, in part, or its strength. Only
  // a trained character's own file (char_…) names one.
  if (typeof a.character === 'string') {
    if (partOfLora(a.character) || !Number.isNaN(num(a.character)) || !mentioned(a.character, ask.all)) delete a.character
  }
  for (const k of ['inputImage', 'input_image', 'image'] as const) {
    if (typeof a[k] === 'string' && /\.(?:safetensors|gguf|ckpt)\b/i.test(a[k])) delete a[k]
  }
  // How much of a picture to change says nothing where there is none.
  if (a.inputImage === undefined && a.input_image === undefined && a.image === undefined) delete a.denoise

  // Numbers: the one the user wrote runs. One the user wrote nothing about is
  // Create's to give.
  for (const k of ['steps', 'cfg', 'seed'] as const) {
    const said = asked[k]
    if (said !== null && ask.single) a[k] = said
    else if (a[k] !== undefined && !(typeof a[k] === 'number' && (hasNumber(numbersOf(ask.all), a[k]) || TOPIC[k].test(wish)))) delete a[k]
  }
  for (const k of ['sampler', 'scheduler', 'vae'] as const) {
    if (a[k] !== undefined && !(typeof a[k] === 'string' && (mentioned(a[k], ask.all) || TOPIC[k].test(wish)))) delete a[k]
  }
  // A shape nobody wrote about is Create's to give. Only where the words can be
  // read: in another language the model's choice stays.
  if (!asked.size && !asked.aspectRatio && !namedIn(ask.all).size && !SHAPE.test(ask.all) && !/\d\s*[x×:]\s*\d/.test(ask.all.replace(FILE, ' ')) && detectorReads(ask.all)) {
    delete a.width
    delete a.height
    delete a.aspectRatio
  }
  if (asked.size && ask.single) { Object.assign(a, asked.size); delete a.aspectRatio }
  else if (asked.aspectRatio && ask.single) { a.aspectRatio = asked.aspectRatio; delete a.width; delete a.height }
  // A size and a ratio that contradict each other were filled in, not meant.
  const ratio = typeof a.aspectRatio === 'string' ? /^\s*(\d+)\s*:\s*(\d+)\s*$/.exec(a.aspectRatio) : null
  if (ratio && typeof a.width === 'number' && typeof a.height === 'number' && Math.abs(a.width / a.height / (Number(ratio[1]) / Number(ratio[2])) - 1) > 0.08) {
    delete a.width
    delete a.height
    delete a.aspectRatio
  }
  for (const k of ['width', 'height', 'denoise'] as const) if (a[k] !== undefined && typeof a[k] !== 'number') delete a[k]
  return { args: a, unknown }
}

/** The text without file names and LoRA strengths: the 2 of watercolor_v2 and
 *  a strength of 0.8 are no step count and no CFG. */
const numbersOf = (text: string) => text.split(FILE).filter((_, i) => i % 2 === 0).map((t, i) => (i ? t.replace(STRENGTH_AFTER, ' ') : t)).join(' ')

const hasNumber = (text: string, n: number) => new RegExp(`(?<![\\d.,])${String(n).replace('.', '[.,]')}(?![\\d]|[.,]\\d)`).test(text)

/** The user calls this file the model ("use the model x.safetensors"). */
function isTheModel(file: string, text: string): boolean {
  const at = text.toLowerCase().indexOf(file.toLowerCase())
  const before = at < 0 ? '' : text.slice(Math.max(0, at - 40), at)
  return /\b(?:model+[lo]?|checkpoint|modell|modelo|modèle|unet)\b[^.\n]*$/i.test(before) && !/lora/i.test(before)
}
