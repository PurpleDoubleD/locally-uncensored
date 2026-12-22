// The rules of the studio models: which fields a model takes, which values are
// valid and what a run costs. There is no data in this file. The caller hands
// in the models and their field schemas, so the same rules run in the browser
// on the public catalogue (studio-catalog.ts) and on the server and in the
// worker on the provider snapshot (studio-upstream.ts). Mirrored in the worker.
export type Schema = { type?: string; properties?: Record<string, Schema>; required?: string[]; enum?: unknown[]; default?: unknown; minimum?: number; maximum?: number; minItems?: number; maxItems?: number; maxLength?: number; items?: Schema; description?: string; disabled?: boolean; format?: string; 'x-lu-views'?: string[] }
// Stufe und Herkunft jedes Cloud-Modells (02.10.2026, Entscheid von David).
// `tier` ordnet die Waehler: 'best' steht oben, 'older' gesammelt unten.
// `weights` sagt, ob genau diese Version offene Gewichte hat ('open'), nur ihre
// Familie ('open-family') oder nie ('closed'). Beides traegt JEDES Modell.
export type ModelTier = 'best' | 'standard' | 'older'
export type ModelWeights = 'open' | 'open-family' | 'closed'
export interface StudioModel {
  sourceModel?: string; promptField?: string
  label: string; kind: 'image' | 'video' | 'audio' | '3d'; adult: boolean
  // `fewFilters` (24.11.2026, David: "Ja, abschwaechen"): an adult model whose
  // upstream still refuses some prompts with its own filter off (Seedream 5.5
  // on the second lane). Its name carries no word of the release and its
  // mark reads "Few Filters" instead of "No Filter". `adult` stays: the
  // account's content policy governs it like every adult model.
  fewFilters?: boolean
  // `typical_s` (13.11.2026, 3D): how long a run usually takes, in seconds.
  // Only where it is long enough that the wait needs a word (a 3D model takes
  // 40 seconds to 6 minutes). Shown beside the running clock, never a promise.
  typical_s?: number
  // `unmeasured` (14.11.2026, 3.1.0): in the catalogue, not on offer until a
  // paid run has checked its price and filter (lib/render/unmeasured-models.ts
  // on the web).
  unmeasured?: boolean
  tier: ModelTier; weights: ModelWeights
  inputs: Record<string, string>; defaults: Record<string, unknown>
  // `resolutionField` / `durationField`: nicht jeder Endpunkt nennt die beiden
  // Groessen gleich. Die Upscaler rechnen ueber `target_resolution`, die
  // ElevenLabs-Musik ueber `music_length_ms`. `unitDivisor` bringt Millisekunden
  // auf Sekunden, `blockSeconds` bildet einen angefangenen Block ab (ElevenLabs
  // rechnet je angefangene Minute), `minSeconds` die Mindestlaenge einer
  // gemessenen Eingabe. Alle vier sind an POST /model/price gemessen.
  // `qualityField` (29.10.2026, GPT Image 2): der Preis haengt an zwei Feldern,
  // Aufloesung und Qualitaet. Der Satz steht dann unter "<Aufloesung>/<Qualitaet>".
  // `perReference` (03.11.2026, MiniMax H3 Video Edit laut the service-Seite):
  // jedes Referenzbild kostet extra, auch das erste, weil das Video die Vorlage
  // ist und kein Bild. Gezaehlt werden die Bilder, die der Lauf wirklich schickt.
  price: { mode: string; rates: Record<string, number>; maxSeconds?: number; extraImage?: number; extraImageRates?: Record<string, number>; perReference?: number
    resolutionField?: string; durationField?: string; unitDivisor?: number; blockSeconds?: number; minSeconds?: number
    perUnitField?: string; qualityField?: string
    // `extraViews` (14.11.2026, Hunyuan3D 3): one flat surcharge as soon as a
    // run has more than one picture, however many further sides it has.
    extraViews?: number
    // `outputFloor` (14.12.2026): mode 'both' bills at least num/den times the
    // added length, rounded up (Seedance 2.5 Extend: 5/3).
    outputFloor?: { num: number; den: number }
    // `stepSeconds` (21.12.2026, Wan 2.7 Scene): the upstream bills the clip
    // as long as it is (4.2 s, not 5), rounded up to the cent. Ours goes up to
    // the next step and the next cent: never under that quote, and the browser
    // and the server, which measure a few milliseconds apart, name one price.
    stepSeconds?: number }
  // `maxSide` (08.11.2026): the longest side in pixels the upstream renders,
  // where its schema does not say so. Z-Image Base refused 1080*1920 with
  // "each side 256..1536" four times in eight days. A larger size is scaled
  // down to fit with its aspect kept (fitSize), it is never refused.
  // 11.11.2026: set on every model with a free size whose schema names no
  // maximum and whose limit is known: measured (z-image, wan-2.2-realism,
  // neta-lumina) or the same endpoint the classic path already keeps at 1536
  // (chroma, prefect-pony). Any other refusal of a size heals in the worker.
  maxSide?: number
  // `lyrics` (28.11.2026, A86, MiniMax Music 3.0): the upstream needs lyrics
  // for a song with vocals, or its own lyrics writer switched on. Its schema
  // marks only the prompt as required, so an empty lyrics box failed there
  // with "A required parameter is missing" after the credits were booked.
  // Without lyrics and without `instrumental` set, `auto` is switched on (the
  // Music tab already says this model writes its own lyrics). Lyrics that are
  // given must be `min` to `max` characters, as the upstream page states.
  lyrics?: { field: string; auto: string; instrumental?: string; min: number; max: number }
  // `promptMax` (28.11.2026, A86): the longest prompt the upstream takes,
  // where its schema does not say so (MiniMax Music 3.0: 2000 characters).
  promptMax?: number
  // `optionMax` (20.12.2026): the same for a text option, where its schema
  // does not say so (Mureka: the style prompt, "up to 1024 characters").
  optionMax?: Record<string, number>
}
/** What only the server and the worker hold for a model: the path it runs on
 *  and what one run costs us there. */
export interface UpstreamStudioModel extends StudioModel { endpoint: string; baselineUsd: number
  // `upstreamCase` (14.12.2026, Wan 3.0 Pro on the second media lane): how
  // the upstream spells our resolution values. The lane writes them upper
  // case ("480P", "2K"), as the MiniMax H3 clips and the pictures there take
  // them; a model that refuses that (Wan 3.0 Pro: "1080P" and "4K" give 400,
  // measured 14.12.2026) says 'lower' and gets them as they are.
  upstreamCase?: 'lower'
  // `upstreamFixed` (14.12.2026, Lustify v8 and WAI Illustrious): fields the
  // lane sends with every run of the model, at the value set here, and that
  // no customer sets. Their schemas have no such field, so no option can carry
  // one. Used where the upstream field is not one the Create settings know
  // (the service's `steps`): a good fixed value instead of a new control.
  upstreamFixed?: Record<string, string | number | boolean>
  // `minPictureSide` (19.12.2026, Seedance 2.6): the fewest pixels on the
  // short side of an input picture, where the model asks for more than the
  // lane's own floor of 256. The worker scales a smaller one up to it.
  minPictureSide?: number }
/** The entry of a classic model that an op runs on. A classic model has up to
 *  four (t2, i2 and their LoRA twins); what an entry holds is the caller's. */
export function opVariant<T>(variants: Record<string, T> | undefined, op = 'generate', lora = false): T | undefined {
  const key = op === 'animate' || op === 'edit' ? 'i2' : 't2'
  return (lora ? variants?.[key + 'Lora'] : undefined) ?? variants?.[key] ?? variants?.i2
}
const HIDDEN = new Set(['enable_base64_output', 'enable_sync_mode'])
// Ein Feld, das eine Datei oder eine Adresse tragen kann und nicht ueber
// `inputs` laeuft (02.10.2026). Ueber `inputs` gehen eigene Dateien: gepruefte
// Groesse, ffprobe, eigene Ablage, Preis aus der echten Laenge. Liesse die
// Optionspruefung so ein Feld durch, gaebe ein roher POST beliebige fremde
// Adressen an den Anbieter. Zaehlt: format uri, oder ein Name mit url, image,
// video, audio, mask oder reference, sofern das Feld Text oder eine Liste
// nimmt (ein Schalter, eine Zahl oder eine feste Auswahl kann keine Adresse
// tragen). Namen auf _id sind Kennungen des Anbieters, keine Dateien.
const MEDIA_NAME = /url|image|video|audio|mask|reference/i
export function isMediaField(key: string, s: Schema): boolean {
  if (/_id$/.test(key)) return false
  const free = (s.type === 'string' && !s.enum) || s.type === 'array' || s.type === undefined
  return free && (s.format === 'uri' || MEDIA_NAME.test(key))
}
// Freie Groesse als Text: Breite und Hoehe je zwischen Schema-Grenze und 4096,
// sonst 256 bis 4096. Der Anbieter rechnet die Flaeche, also Preis und
// Speicher haengen daran.
const SIZE_MIN = 256, SIZE_MAX = 4096
function validSize(value: unknown, schema: Schema): boolean {
  if (typeof value !== 'string' || !/^\d+\*\d+$/.test(value)) return false
  const lo = Math.max(schema.minimum ?? SIZE_MIN, SIZE_MIN), hi = Math.min(schema.maximum ?? SIZE_MAX, SIZE_MAX)
  return value.split('*').every(v => Number(v) >= lo && Number(v) <= hi)
}
/** A "w*h" size scaled down so its longer side is at most `maxSide`, the
 *  aspect kept. Both sides land on a multiple of 16 and stay between 256 and
 *  `maxSide`. A size that fits stays exactly as it was asked for. */
export function fitSize(value: string, maxSide: number): string {
  const m = /^(\d+)\*(\d+)$/.exec(value)
  if (!m) return value
  const w = Number(m[1]), h = Number(m[2])
  if (Math.max(w, h) <= maxSide) return value
  const scale = maxSide / Math.max(w, h)
  const side = (v: number) => Math.min(maxSide, Math.max(SIZE_MIN, Math.floor(v * scale / 16) * 16))
  return `${side(w)}*${side(h)}`
}
// The strongest a LoRA may be applied (08.11.2026). Every LoRA path of the
// upstream that states a limit says 0 to 4, and OpenVideo + Style LoRA, whose
// schema states none, refused a scale of 5 with "must be at most 4". A scale
// outside is brought to the nearest end, never refused, so an old client that
// still sends 5 gets its run.
export const LORA_SCALE_MAX = 4
function fitLoras(value: unknown, schema: Schema): unknown {
  if (!Array.isArray(value)) return value
  const s = schema.items?.properties?.scale
  if (!s) return value
  const lo = s.minimum ?? 0, hi = Math.min(s.maximum ?? LORA_SCALE_MAX, LORA_SCALE_MAX)
  return value.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row
    const scale = (row as Record<string, unknown>).scale
    if (typeof scale !== 'number' || !Number.isFinite(scale)) return row
    return { ...row, scale: Math.min(hi, Math.max(lo, scale)) }
  })
}
/** The longest side a free "w*h" size may have on this model: the measured
 *  `maxSide`, the schema maximum and our own ceiling, whichever is smallest. */
export function sizeLimit(model: Pick<StudioModel, 'maxSide'>, schema: Schema): number {
  return Math.min(model.maxSide ?? SIZE_MAX, schema.maximum ?? SIZE_MAX, SIZE_MAX)
}
/** A value of a model option brought inside the limits the upstream keeps.
 *  A size too large for the model (11.11.2026, also above its schema maximum)
 *  is scaled down before it is checked, so it never fails on its size. */
function fitOption(key: string, value: unknown, schema: Schema, model: StudioModel): unknown {
  // A size outside 256..4096 stays refused (validate): only a sensible size
  // the model cannot render is fitted.
  if (key === 'size' && !schema.enum && validSize(value, {})) return fitSize(value as string, sizeLimit(model, schema))
  if (key === 'loras') return fitLoras(value, schema)
  return value
}
/** The lyrics rule of a song model (see StudioModel.lyrics), on the options
 *  that go out. Empty lyrics leave the body; a song with vocals and no lyrics
 *  gets the upstream's own lyrics writer instead of a refusal there. */
function fitLyrics(options: Record<string, unknown>, rule: NonNullable<StudioModel['lyrics']>): void {
  const text = typeof options[rule.field] === 'string' ? (options[rule.field] as string).trim() : ''
  if (!text) {
    delete options[rule.field]
    if (!(rule.instrumental && options[rule.instrumental] === true)) options[rule.auto] = true
    return
  }
}
/** A text over the limits the upstream sets on it, said in words (A86b): the
 *  prompt longer than the model reads, a text option longer than its schema
 *  allows, lyrics outside the song model's range. The Create button shows the
 *  same sentence before a click that the server answers after one. */
function textProblem(m: StudioModel, schema: Schema, prompt: string | null, options: Record<string, unknown>): string | null {
  const promptSchema = schema.properties?.[m.promptField ?? 'prompt']
  if (prompt !== null) {
    const caps = [m.promptMax, promptSchema ? promptSchema.maxLength ?? 4000 : undefined].filter((n): n is number => n !== undefined)
    const cap = caps.length ? Math.min(...caps) : undefined
    if (cap !== undefined && prompt.length > cap) return `The prompt can be at most ${cap} characters for this model`
  }
  const rule = m.lyrics
  if (rule) {
    const text = typeof options[rule.field] === 'string' ? (options[rule.field] as string).trim() : ''
    if (text && (text.length < rule.min || text.length > rule.max)) return `Lyrics need ${rule.min} to ${rule.max} characters, or leave them empty`
  }
  for (const [key, value] of Object.entries(options)) {
    const s = schema.properties?.[key]
    if (key === rule?.field || s?.type !== 'string' || typeof value !== 'string') continue
    const cap = Math.min(m.optionMax?.[key] ?? Infinity, s.maxLength ?? 4000)
    // The style prompt of a song model whose main text is the lyrics is called
    // so on the Music tab, so the sentence says which box is too long.
    const name = key === 'prompt' ? 'The style prompt' : `${key.charAt(0).toUpperCase()}${key.slice(1).replace(/_/g, ' ')}`
    if (value.length > cap) return `${name} can be at most ${cap} characters`
  }
  return null
}
function validate(value: unknown, schema: Schema, name: string): void {
  if(name==='size'&&!schema.enum&&!validSize(value,schema))throw new Error('Size must be width*height in pixels, each side 256 to 4096')
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`Choose a supported ${name}`)
  if (schema.type === 'string' && (typeof value !== 'string' || value.length > (schema.maxLength ?? 4000))) throw new Error(`Invalid ${name}`)
  if (schema.type === 'boolean' && typeof value !== 'boolean') throw new Error(`Invalid ${name}`)
  if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)) ||
      (schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum)) throw new Error(`Invalid ${name}`)
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? 30)) throw new Error(`Invalid ${name}`)
    for (const v of value) validate(v,schema.items ?? {},name)
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${name}`)
    const obj = value as Record<string, unknown>
    for (const required of schema.required ?? []) if (obj[required] === undefined) throw new Error(`Missing ${name}.${required}`)
    for (const [k,v] of Object.entries(obj)) {
      if (!schema.properties?.[k]) throw new Error(`Unsupported ${name}.${k}`)
      validate(v,schema.properties[k],`${name}.${k}`)
    }
  }
}
/** A list of pictures goes out as the provider's own named fields (14.11.2026,
 *  3D). Some endpoints take the sides of an object as image, left_image,
 *  back_image and right_image instead of one list. The snapshot gives them one
 *  list field with `x-lu-views` naming those fields in order, so every client
 *  stages, counts and prices a list as everywhere else. This turns the list
 *  into the named fields, for the run and for the price quote alike. */
export function spreadViews(schema: Schema, body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body }
  for (const [key, s] of Object.entries(schema.properties ?? {})) {
    const views = s['x-lu-views']
    if (!views || !(key in out)) continue
    const list = Array.isArray(out[key]) ? out[key] as unknown[] : [out[key]]
    if (list.length > views.length) throw new Error(`Too many pictures for ${key}`)
    delete out[key]
    list.forEach((value, i) => { out[views[i]] = value })
  }
  return out
}
/** The rules over one set of models. `schemaOf` names the field schema of a
 *  model that is in the set. */
export function studioRules<M extends StudioModel>(
  models: Record<string, M>,
  schemaOf: (id: string, model: M) => Schema,
  /** A stored option value as it goes out today (web: renamed-values.ts). */
  carry?: (id: string, key: string, value: unknown, schema: Schema) => unknown,
) {
  function studioSchema(id: string): Schema {
    const model = models[id]
    if (!model) throw new Error('Unknown studio model')
    return schemaOf(id, model)
  }
  function studioFields(id: string): Record<string, Schema> {
    const m = models[id]
    return Object.fromEntries(Object.entries(studioSchema(id).properties ?? {}).filter(([key,s]) =>
      !m.inputs[key] && key !== (m.promptField ?? 'prompt') && !HIDDEN.has(key) && !s.disabled && !isMediaField(key, s)))
  }
  function studioOptions(id: string, prompt: string, raw: unknown, checkPrompt = true): Record<string, unknown> {
    if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) throw new Error('Invalid model options')
    const schema = studioSchema(id), m = models[id], fields = studioFields(id)
    const tooLong = textProblem(m, schema, checkPrompt ? prompt : null, { ...m.defaults, ...(raw as Record<string, unknown> | undefined) })
    if (tooLong) throw new Error(tooLong)
    const options: Record<string, unknown> = { ...m.defaults }
    for (const [k,s] of Object.entries(fields)) if (s.default !== undefined && !(k in options)) options[k] = s.default
    for (const [k,asked] of Object.entries((raw ?? {}) as Record<string,unknown>)) {
      if (!fields[k]) throw new Error(`Unsupported model option: ${k}`)
      // A choice the upstream renamed or dropped since it was stored (a
      // preset, a repeated run): the caller's carry gives the value today.
      const v = fitOption(k, carry ? carry(id, k, asked, fields[k]) : asked, fields[k], m)
      validate(v, fields[k],k); options[k] = v
    }
    for (const [key,value] of Object.entries(options)) {
      if (!schema.properties?.[key]) throw new Error(`Unsupported default: ${key}`)
      validate(value,schema.properties[key],key)
    }
    const promptField=m.promptField??'prompt'
    if (checkPrompt && schema.required?.includes(promptField) && !prompt.trim()) throw new Error('Enter a prompt before starting')
    if (checkPrompt && schema.properties?.[promptField]) validate(prompt,schema.properties[promptField],'prompt')
    for (const k of schema.required ?? []) if (!m.inputs[k] && k !== promptField && options[k] === undefined) throw new Error(`Missing ${k}`)
    if (m.lyrics) fitLyrics(options, m.lyrics)
    return options
  }
  function studioCredits(id: string, options: Record<string,unknown>, measuredSeconds?: number, imageCount = 1, promptLength = 100, referenceCount = 0): number {
    const m = models[id]; if (!m) throw new Error('Unknown studio model')
    const resolution = String(options[m.price.resolutionField ?? 'resolution'] ?? 'default')
    const rate = m.price.rates[m.price.qualityField ? `${resolution}/${String(options[m.price.qualityField])}` : resolution]
    if (rate === undefined) throw new Error('Unpriced resolution')
    let seconds = m.price.mode === 'characters' ? Math.max(1,promptLength/100) : 1
    if (m.price.mode === 'output') {
      seconds = Number(options[m.price.durationField ?? 'duration']) / (m.price.unitDivisor ?? 1)
      // Ein angefangener Block zaehlt voll, weil der Anbieter ihn voll berechnet.
      if (m.price.blockSeconds) seconds = Math.ceil(seconds / m.price.blockSeconds - 1e-9) * m.price.blockSeconds
    }
    // 'input' zahlt die gemessene Eingabe, 'both' die Eingabe UND die angehaengte
    // Laenge: Seedance berechnet beim Verlaengern den ganzen fertigen Clip.
    // 'inout' (Video-Edit bei MiniMax H3, am 02.10.2026 an
    // /model/price gemessen): der halbe Satz auf die ganzen Eingabesekunden plus
    // der halbe Satz auf die Ausgabedauer. Ohne `duration` gilt die Eingabelaenge.
    if (m.price.mode === 'input' || m.price.mode === 'both' || m.price.mode === 'inout') {
      if (!measuredSeconds || !Number.isFinite(measuredSeconds) || measuredSeconds > (m.price.maxSeconds ?? 120)) throw new Error(`Input must be no longer than ${m.price.maxSeconds ?? 120} seconds`)
      seconds = Math.max(m.price.minSeconds ?? 3,Math.ceil(measuredSeconds / (m.price.stepSeconds ?? 1) - 1e-9) * (m.price.stepSeconds ?? 1))
      if (m.price.mode === 'both') {
        const out = Number(options[m.price.durationField ?? 'duration'])
        seconds += out
        // `outputFloor` (14.12.2026, Seedance 2.5 Extend, an /model/price
        // gemessen, 54 Punkte): der Anbieter rechnet mindestens das 5/3-Fache
        // der angehaengten Laenge, aufgerundet. 5 s Eingabe plus 30 s sind 50 s,
        // nicht 35 s. Ohne den Boden zeigte Create bis zu 30 % weniger, als die
        // Quote bucht.
        const floor = m.price.outputFloor
        if (floor) seconds = Math.max(seconds, Math.ceil(out * floor.num / floor.den - 1e-9))
      }
      if (m.price.mode === 'inout') {
        const out = options[m.price.durationField ?? 'duration'] === undefined ? seconds : Number(options[m.price.durationField ?? 'duration'])
        seconds = (seconds + out) / 2
      }
    }
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Invalid duration')
    // Ein Endpunkt, der nach Bildpunkten abrechnet, bringt seinen eigenen Faktor
    // mit (Crystal: Preis je Megapixel je Sekunde).
    // Ein abgeschaltetes Feld (num_images) fehlt in den Optionen: der Anbieter nimmt dann seinen Standard 1.
    const units = m.price.perUnitField ? Number(options[m.price.perUnitField] ?? 1) : 1
    if (!Number.isFinite(units) || units <= 0) throw new Error('Invalid size')
    // Jedes weitere Eingabebild, bei manchen Modellen je Aufloesung (Qwen Image
    // 2.1 Edit 0,01/0,015/0,02, FLUX 3 Klein Edit 0,005/0,01/0,01 am
    // 19.11.2026 an /model/price gemessen), sonst ein Satz fuer alle.
    const extra = m.price.extraImageRates?.[m.price.qualityField ? `${resolution}/${String(options[m.price.qualityField])}` : resolution] ?? m.price.extraImage ?? 0
    if (m.price.stepSeconds) return Math.ceil(rate * seconds * units * 100 - 1e-8) * 1000
    return Math.ceil((rate * seconds * units + extra * Math.max(0,imageCount-1) + (m.price.perReference ?? 0) * referenceCount + (imageCount > 1 ? m.price.extraViews ?? 0 : 0)) * 100000 - 1e-8)
  }
  function studioBaseCredits(id: string): number {
    const schema = studioSchema(id), m = models[id]
    const options: Record<string, unknown> = { ...m.defaults }
    // A disabled field never goes out (14.11.2026): the upstream takes its own
    // default, which the run's price already is (Hi3D's resolution).
    for (const [key, s] of Object.entries(schema.properties ?? {})) if (!(key in options) && s.default !== undefined && !s.disabled) options[key] = s.default
    return studioCredits(id,options,5)
  }

  function studioPreviewCredits(id: string, raw: Record<string,unknown>, seconds?: number, imageCount = 1, promptLength = 100, referenceCount = 0): number | null {
    try { return studioCredits(id,studioOptions(id,'',raw,false),seconds,imageCount,promptLength,referenceCount) } catch { return null }
  }
  /** What stops a run on the length of a text, before it is sent (A86b). Null
   *  when the texts fit, or the model is not in this set. */
  function studioTextProblem(id: string, prompt: string, raw: Record<string, unknown>): string | null {
    const m = models[id]
    return m ? textProblem(m, studioSchema(id), prompt, { ...m.defaults, ...raw }) : null
  }
  return { studioSchema, studioFields, studioOptions, studioTextProblem, studioCredits, studioBaseCredits, studioPreviewCredits }
}
