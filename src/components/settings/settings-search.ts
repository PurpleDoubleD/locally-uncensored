/**
 * The search over the settings. It looks in names, descriptions and the
 * headings above them, in the language of the app and in English, and only at
 * settings that exist here: Cloud mode has no voice calls, a Mac no ComfyUI.
 */
import { en, type MessageKey } from '../../i18n/en'
import { getUiLanguage, t, type Translate } from '../../i18n'
import { PAGE_LABEL_KEYS, SETTINGS_GROUPS, SETTINGS_PAGE_IDS, groupOf, sectionLabel, sectionsFor, type SettingsPageId, type SettingsSectionFlags } from './settings-nav'
import { SETTINGS_INDEX } from './settings-search-index'

export interface SettingsHit {
  page: SettingsPageId
  section: string
  label: string
  /** The sentence that holds the words, when the name does not. */
  snippet?: string
  /** "Agent › Limits" */
  path: string
}

/** Settings whose text is in the dictionary: section, name, description. */
const KEYED: readonly { page: SettingsPageId; section: string; label: MessageKey | { plain: string }; texts?: readonly MessageKey[]; words?: string; local?: true }[] = [
  { page: 'appearance', section: 'Appearance', label: 'settings.language', texts: ['settings.languageHint'], words: 'English, Italiano, Italian, translation.' },
  { page: 'appearance', section: 'Appearance', label: 'settings.theme', texts: ['settings.light', 'settings.dark'], words: 'Dark mode, light mode, colors.' },
  { page: 'appearance', section: 'Appearance', label: { plain: 'Profile picture' }, words: 'Shown next to your messages. It stays on this computer. Avatar, photo.' },
  { page: 'appearance', section: 'Appearance', label: 'settings.emoji', words: 'Emoji, emoticons, smileys.' },
  { page: 'appearance', section: 'Appearance', label: 'settings.enterKey', texts: ['settings.enterKeyTitle', 'settings.enterSends', 'settings.enterNewLine', 'settings.enterEditResend'], words: 'Enter sends, Shift+Enter adds a line. Send message, keyboard.' },
  { page: 'chat', section: 'Answers', label: 'settings.temperature', words: 'Controls how random the answers are. Low: focused and repeatable. Above 1.2: answers can turn into random text. Creativity, sampling.' },
  { page: 'chat', section: 'Answers', label: { plain: 'Top P' }, words: 'Sampling, nucleus.' },
  { page: 'chat', section: 'Answers', label: { plain: 'Top K' }, words: 'Sampling.' },
  { page: 'chat', section: 'Answers', label: 'settings.maxTokens', texts: ['settings.maxTokensNote'], words: 'Length of an answer.' },
  { page: 'chat', section: 'Answers', label: 'settings.thinkBudget', texts: ['settings.thinkBudgetNote', 'settings.thinkBudgetTitle'], words: 'Reasoning.' },
  { page: 'chat', section: 'Answers', label: { plain: 'Chat reply timeout (s)' }, local: true, words: 'Seconds a chat waits for the first word of an answer from a local backend before LU gives up. Loading a large model or reading a very long prompt can take longer than the default of 10 minutes. Off waits as long as the connection stays open. Stop always ends the wait.' },
  { page: 'chat', section: 'Long chats', label: 'settings.contextWindow', texts: ['settings.contextWindowNote', 'settings.contextWindowTitle'], words: 'Context length, num_ctx.' },
  { page: 'chat', section: 'Long chats', label: 'settings.autoCompact', texts: ['settings.autoCompactNote'], words: 'Summary.' },
  { page: 'chat', section: 'Long chats', label: 'settings.compactAt', texts: ['settings.compactNote', 'settings.compactAtTitle'], words: '/compact, percent.' },
  { page: 'chat', section: 'Long chats', label: { plain: 'Recall older messages' }, words: 'Older messages a compaction or the context limit leaves out are indexed on this computer. With each new message, the few that relate to it most are sent along word for word, so their details are not lost. Depth, piece size, embedding model. Install the search model.' },
  { page: 'chat', section: 'Long chats', label: 'settings.attachedFileLimit', texts: ['settings.attachedFileNote', 'settings.attachedFileLimitTitle'], words: 'Attachment, document.' },
  { page: 'help', section: 'Setup and handbook', label: 'settings.onboardingRerun', texts: ['settings.onboardingRerunText'], words: 'Setup wizard, how the first start works.' },
  { page: 'help', section: 'Setup and handbook', label: 'settings.handbook', texts: ['settings.handbookText', 'settings.handbookOpen'], words: 'Help, documentation, manual.' },
]

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
/** Words as typed, without the marks around them. "/loop" and "top-n" stay. */
const wordsOf = (q: string) => plain(q).split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}/]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean)

interface Entry { page: SettingsPageId; section: string; label: string; also: string; text: string }

function entries(tr: Translate, flags: SettingsSectionFlags): Entry[] {
  const english = getUiLanguage() === 'en'
  const keyed = KEYED.filter((k) => !k.local || flags.local).map((k): Entry => {
    const label = typeof k.label === 'string' ? tr(k.label) : k.label.plain
    const texts = k.texts ?? []
    return {
      page: k.page,
      section: k.section,
      label,
      also: english || typeof k.label !== 'string' ? '' : en[k.label],
      text: [...texts.map((x) => tr(x)), k.words ?? '', ...(english ? [] : texts.map((x) => en[x]))].join(' '),
    }
  })
  const rest = SETTINGS_INDEX
    .filter((e) => e.only !== 'comfyui' || flags.comfyui)
    .map((e): Entry => ({ page: e.page, section: e.section, label: e.label, also: '', text: e.text }))
  return [...keyed, ...rest]
    .filter((e) => sectionsFor(e.page, flags).includes(e.section))
    .sort((a, b) => SETTINGS_PAGE_IDS.indexOf(a.page) - SETTINGS_PAGE_IDS.indexOf(b.page))
}

export function searchSettings(query: string, flags: SettingsSectionFlags): SettingsHit[] {
  const words = wordsOf(query)
  if (words.length === 0) return []
  const found: { hit: SettingsHit; rank: number }[] = []
  for (const e of entries(t, flags)) {
    const label = plain(`${e.label} ${e.also}`)
    const heads = plain([sectionLabel(e.section, t), e.section, t(PAGE_LABEL_KEYS[e.page]), en[PAGE_LABEL_KEYS[e.page]]].join(' '))
    const text = plain(e.text)
    if (!words.every((w) => label.includes(w) || heads.includes(w) || text.includes(w))) continue
    const rank = label.startsWith(words.join(' ')) ? 0 : words.every((w) => label.includes(w)) ? 1 : words.every((w) => label.includes(w) || heads.includes(w)) ? 2 : 3
    const missing = words.find((w) => !label.includes(w) && text.includes(w))
    const snippet = missing ? e.text.split(/(?<=[.:])\s+/).find((s) => plain(s).includes(missing)) : undefined
    const group = e.page === 'account' ? '' : `${t(SETTINGS_GROUPS.find((g) => g.id === groupOf(e.page))!.label)} › `
    found.push({ rank, hit: { page: e.page, section: e.section, label: e.label, snippet, path: `${group}${t(PAGE_LABEL_KEYS[e.page])}` } })
  }
  return found.sort((a, b) => a.rank - b.rank).map((f) => f.hit)
}
