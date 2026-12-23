// Choices an upstream renamed or dropped, for values a customer already has:
// a preset, a past run that is repeated, the settings of a chat order.
//
// Seed Speech 2.0 (04.12.2026, schema watcher): the upstream replaced its
// whole voice list. Every old name ("stokie_en", "sven_de", ...) is gone, the
// new ones read "<language>_<gender>_<name>_uranus_bigtts". The upstream's own
// table of old names (x-enum-aliases, read 10.12.2026, A124) says which new
// voice each old one became: that voice carries over. An old voice without a
// successor we offer runs with the model's default voice, and the form says so.

import type { Schema } from './studio-contract'

/** Old value to new value, per model and field, as the upstream maps them. */
const RENAMED: Record<string, Record<string, Record<string, string>>> = {
  'seed-speech-tts': {
    voice: {
      vivi_mixed_en_zh_ja_es_id: 'zh_female_vv_uranus_bigtts',
      mindy_en_es_id_pt_zh: 'zh_female_xiaohe_uranus_bigtts',
      stokie_en: 'en_female_stokie_uranus_bigtts',
      dacey_en: 'en_female_dacey_uranus_bigtts',
      tim_en: 'en_male_tim_uranus_bigtts',
      cedric_en_zh: 'zh_male_taocheng_uranus_bigtts',
      sophie_en_zh: 'zh_male_sophie_uranus_bigtts',
      jean_en_zh: 'zh_female_yingyujiaoxue_uranus_bigtts',
      magnus_en_zh: 'zh_male_dayi_uranus_bigtts',
      mabel_en_zh: 'zh_female_mizai_uranus_bigtts',
      nadia_en_zh: 'zh_female_jitangnv_uranus_bigtts',
      opal_en_zh: 'zh_female_meilinvyou_uranus_bigtts',
      pearl_en_zh: 'zh_female_liuchangnv_uranus_bigtts',
      quentin_en_zh: 'zh_male_ruyayichen_uranus_bigtts',
      corinne_mixed_en_zh: 'zh_female_cancan_uranus_bigtts',
      esther_mixed_en_zh: 'zh_female_tianmeixiaoyuan_uranus_bigtts',
      gigi_mixed_en_zh: 'zh_female_shuangkuaisisi_uranus_bigtts',
      lyla_mixed_en_zh: 'zh_female_xiaoxue_uranus_bigtts',
      daisy_mixed_en_zh: 'zh_female_yuanqi_uranus_bigtts',
      tracy_es_zh: 'zh_female_kefunvsheng_uranus_bigtts',
      jess_ja_es_id_pt_en_zh: 'zh_male_shaonianzixin_uranus_bigtts',
      pinky_es_ko_mixed_en_zh: 'zh_female_linjianvhai_uranus_bigtts',
      sandy_es_mixed_en_zh: 'zh_female_sajiaoxuemei_uranus_bigtts',
      monkey_king_zh: 'zh_male_sunwukong_uranus_bigtts',
      sven_de: 'de_male_sven_uranus_bigtts',
      minimi_ja: 'ja_female_minimi_uranus_bigtts',
      usseau_fr: 'fr_male_usseau_uranus_bigtts',
      felipe_es: 'mx_male_felipe_uranus_bigtts',
      han_id: 'id_male_han_uranus_bigtts',
      martins_pt: 'pt_male_martins_uranus_bigtts',
      enzo_it: 'it_male_enzo_uranus_bigtts',
      shane_ko: 'ko_male_shane_uranus_bigtts',
    },
  },
}

/** Old values the upstream dropped, or renamed to a voice we do not offer
 *  (holly: a cartoon character, kian: a bare code). */
const RETIRED: Record<string, Record<string, readonly string[]>> = {
  'seed-speech-tts': {
    voice: [
      'kian_en_zh', 'vienna_mixed_en_zh', 'alina_mixed_en_zh', 'freya_mixed_en_zh', 'holly_mixed_en_zh',
      'sweety_ja_es', 'bonnie_zh', 'felix_zh', 'celeste_zh',
    ],
  },
}

export type Carried = { value: unknown; replaced: null | 'renamed' | 'default' }

/** A stored value of a model option as it goes out today. A renamed choice
 *  becomes its new name, a dropped one the field's default. Anything else,
 *  valid or not, is left as it is for the usual check. */
export function carriedValue(model: string, field: string, value: unknown, schema: Schema | undefined): Carried {
  if (typeof value !== 'string' || !schema?.enum || schema.enum.includes(value)) return { value, replaced: null }
  const renamed = RENAMED[model]?.[field]?.[value]
  if (renamed !== undefined && schema.enum.includes(renamed)) return { value: renamed, replaced: 'renamed' }
  const retired = RETIRED[model]?.[field]?.includes(value) || renamed !== undefined
  if (retired && schema.default !== undefined) return { value: schema.default, replaced: 'default' }
  return { value, replaced: null }
}

/** What the form says under a field whose stored value was replaced. */
export function carriedNote(model: string, field: string, value: unknown, schema: Schema | undefined): string | null {
  const carried = carriedValue(model, field, value, schema)
  if (carried.replaced !== 'default') return null
  const name = field.charAt(0).toUpperCase() + field.slice(1).replace(/_/g, ' ')
  return `${name} ${plainOld(String(value))} is no longer offered. ${optionLabel(field, carried.value)} is used instead.`
}

/** "sven_de" -> "Sven": the old names started with the speaker. */
function plainOld(value: string): string {
  const first = value.split('_')[0]
  return first.charAt(0).toUpperCase() + first.slice(1)
}

const LANGUAGES: Record<string, string> = {
  en: 'English', zh: 'Chinese', ja: 'Japanese', id: 'Indonesian', pt: 'Portuguese', th: 'Thai',
  mx: 'Mexican Spanish', es: 'Spanish', vi: 'Vietnamese', ru: 'Russian', ko: 'Korean', ms: 'Malay',
  tl: 'Filipino', fr: 'French', ar: 'Arabic', it: 'Italian', de: 'German',
}
const SEED_VOICE = /^([a-z]{2})_(?:female|male)_([a-z-]+)_uranus_bigtts$/

/** How a choice reads in a list. A Seed Speech voice id reads as the speaker's
 *  name, with its language when that is not English ("Sven (German)"); every
 *  other value as it is. */
export function optionLabel(field: string, value: unknown): string {
  const text = String(value)
  if (field !== 'voice') return text
  const m = SEED_VOICE.exec(text)
  if (!m) return text
  const name = m[2].split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
  return m[1] === 'en' ? name : `${name} (${LANGUAGES[m[1]] ?? m[1]})`
}
