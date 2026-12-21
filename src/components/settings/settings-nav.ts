/**
 * The structure of the settings as data (3.1.9: one page per topic).
 *
 *  1. `SETTINGS_GROUPS` is the rail: four groups that are also the reset
 *     scopes, and under each the pages. Exactly one page shows at a time,
 *     nothing folds.
 *  2. `sectionsFor()` is what a page renders, in render order, under the
 *     same conditions as the JSX. `__tests__/settings-pages.test.ts` reads the
 *     `<Section title="…">` literals of SettingsPage.tsx and compares them
 *     with this list, so the two cannot drift.
 *  3. `sectionAnchorId()` is the one derivation title → anchor.
 *
 * What a user can type to find a setting is settings-search.ts.
 */
import type { SettingsTab } from '../../lib/settings-reset'
import type { MessageKey } from '../../i18n'

/**
 * GH #288: the heading of each section in the language of the app. The
 * English title stays the section's name in the code (anchor, remembered
 * open state, the `<Section title>` literals the rail test reads); what the
 * rail and the heading show is the text of this key. `en[key]` is the title
 * itself (held by `i18n/__tests__/dictionaries.test.ts`), so English reads as
 * before.
 */
export const SECTION_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  'LU Cloud Account': 'section.account',
  'Appearance': 'section.appearance',
  'Answers': 'section.answers',
  'Long chats': 'section.longChats',
  'Content policy': 'section.contentPolicy',
  'Privacy': 'section.privacy',
  'Chat Backup': 'section.backup',
  'Import from other chatbots': 'section.import',
  'Updates': 'section.updates',
  'Troubleshoot': 'section.troubleshoot',
  'Setup and handbook': 'section.onboarding',
  'Reset': 'section.reset',
  'Providers': 'section.providers',
  'Storage': 'section.storage',
  'Hugging Face token': 'section.hfToken',
  'CivitAI API key': 'section.civitai',
  'Cloud API Keys': 'section.cloudKeys',
  'Unused models': 'section.unusedModels',
  'Hardware (GPU picker)': 'section.hardwarePicker',
  'Hardware': 'section.hardware',
  'LU Engine (expert)': 'section.engineExpert',
  'Rendering': 'section.rendering',
  'ComfyUI (Image & Video)': 'section.comfyui',
  'ComfyUI node packs': 'section.comfyNodes',
  'Local Media (Apple MLX)': 'section.mlx',
  'Before a tool runs': 'section.agentPermissions',
  'Commands': 'section.commands',
  'Allowed commands': 'section.allowedCommands',
  'Agent runs': 'section.limits',
  'Sub-agents': 'section.subAgents',
  'Computer control': 'section.computer',
  'Skills': 'section.skills',
  'MCP Servers': 'section.mcp',
  'Agent Workflows': 'section.agentWorkflows',
  'Tool list': 'section.toolList',
  'Web search': 'section.webSearch',
  'Memory': 'section.memory',
  'Personas': 'section.personas',
  'Coding Agent': 'section.codingAgent',
  'Agent mode': 'section.agentMode',
  'Watchers': 'section.watchers',
  'Changes by the agent': 'section.agentChanges',
  'Microphone and dictation': 'section.dictation',
  'Read aloud': 'section.readAloud',
  'Voice calls': 'section.voiceCalls',
  'Remote Access': 'section.remoteAccess',
  'Local API': 'section.localApi',
}

/** The shown heading of a section; a title without a key shows as it is. */
export function sectionLabel(title: string, tr: (key: MessageKey) => string): string {
  const key = SECTION_LABEL_KEYS[title]
  return key ? tr(key) : title
}

/**
 * Titel → DOM-`id`. Kleinbuchstaben, alles Nicht-Alphanumerische wird zu
 * einem Bindestrich, das Praefix haelt die ids aus dem globalen id-Raum der
 * App heraus ("Speech" ist ein zu naheliegender Name, um ihn unpraefixiert zu
 * vergeben).
 */
export function sectionAnchorId(title: string): string {
  return `set-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`
}

/**
 * Die Bedingungen, unter denen einzelne Sektionen ueberhaupt gerendert
 * werden. Genau die Ausdruecke, die im JSX vor der Sektion stehen — hier
 * benannt, damit Rail und Inhalt dieselbe Wahrheit lesen.
 */
export interface SettingsSectionFlags {
  /** `!isMlxImageHost()`: der GPU-Picker ist auf Apple Silicon durchweg ein No-op; der Mac bekommt an derselben Stelle die Anzeige „Hardware“ ohne Waehler. */
  gpuPicker: boolean
  /** `builtinManaged` — der Expertenblock existiert nur, wenn der openai-Slot die eigene Engine IST. */
  builtinExpert: boolean
  /** `!isMlxImageHost()` — Windows/Linux bekommen ComfyUI, der Mac an derselben Stelle MLX. */
  comfyui: boolean
  /** `FEATURE_FLAGS.AGENT_MODE` */
  agentMode: boolean
  /** `FEATURE_FLAGS.AGENT_WORKFLOWS` */
  agentWorkflows: boolean
  /** `settings.appMode !== 'cloud'`: rendering limits and voice calls exist on this computer only. */
  local: boolean
  /** `isTauri()`: the desktop app. Watchers and the command sandbox and
   *  approvals live in its Rust side; the browser build has neither. */
  desktop: boolean
}

export type SettingsPageId =
  | 'account'
  | 'appearance' | 'chat' | 'privacy' | 'backup' | 'help'
  | 'providers' | 'storage' | 'keys' | 'engine' | 'media'
  | 'permissions' | 'limits' | 'computer' | 'tools' | 'search' | 'memory' | 'coding' | 'activity'
  | 'dictation' | 'read-aloud' | 'voice-calls'
  | 'remote' | 'local-api'

export const PAGE_LABEL_KEYS: Readonly<Record<SettingsPageId, MessageKey>> = {
  account: 'settings.page.account',
  appearance: 'settings.page.appearance',
  chat: 'settings.page.chat',
  privacy: 'settings.page.privacy',
  backup: 'settings.page.backup',
  help: 'settings.page.help',
  providers: 'settings.page.providers',
  storage: 'settings.page.storage',
  keys: 'settings.page.keys',
  engine: 'settings.page.engine',
  media: 'settings.page.media',
  permissions: 'settings.page.permissions',
  limits: 'settings.page.limits',
  computer: 'settings.page.computer',
  tools: 'settings.page.tools',
  search: 'settings.page.search',
  memory: 'settings.page.memory',
  coding: 'settings.page.coding',
  activity: 'settings.page.activity',
  dictation: 'settings.page.dictation',
  'read-aloud': 'settings.page.readAloud',
  'voice-calls': 'settings.page.voiceCalls',
  remote: 'settings.page.remote',
  'local-api': 'settings.page.localApi',
}

/** The rail. The account is not in it: it stands at its foot. */
export const SETTINGS_GROUPS: readonly { id: SettingsTab; label: MessageKey; pages: readonly SettingsPageId[] }[] = [
  { id: 'general', label: 'settings.tab.general', pages: ['appearance', 'chat', 'privacy', 'backup', 'help'] },
  { id: 'backends', label: 'settings.tab.backends', pages: ['providers', 'storage', 'keys', 'engine', 'media'] },
  { id: 'agent', label: 'settings.tab.agent', pages: ['permissions', 'limits', 'computer', 'tools', 'search', 'memory', 'coding', 'activity'] },
  { id: 'voice', label: 'settings.tab.voice', pages: ['dictation', 'read-aloud', 'voice-calls'] },
  { id: 'remote', label: 'settings.tab.remote', pages: ['remote', 'local-api'] },
]

export const SETTINGS_PAGE_IDS: readonly SettingsPageId[] = ['account', ...SETTINGS_GROUPS.flatMap((g) => g.pages)]

/** The group a page belongs to; the account opens from anywhere. */
export function groupOf(page: SettingsPageId): SettingsTab {
  return SETTINGS_GROUPS.find((g) => g.pages.includes(page))?.id ?? 'general'
}

/** The first page of a group: where a link that only knows the group lands. */
export function firstPageOf(tab: SettingsTab): SettingsPageId {
  return SETTINGS_GROUPS.find((g) => g.id === tab)?.pages[0] ?? 'appearance'
}

/** The sections of a page, in render order. A page without any is not offered. */
export function sectionsFor(page: SettingsPageId, flags: SettingsSectionFlags): string[] {
  const agent = (...titles: string[]) => (flags.agentMode ? titles : [])
  switch (page) {
    case 'account': return ['LU Cloud Account']
    case 'appearance': return ['Appearance']
    case 'chat': return ['Answers', 'Long chats']
    case 'privacy': return ['Content policy', 'Privacy']
    case 'backup': return ['Chat Backup', 'Import from other chatbots']
    case 'help': return ['Updates', 'Troubleshoot', 'Setup and handbook', 'Reset']
    case 'providers': return ['Providers']
    case 'storage': return ['Storage']
    case 'keys': return ['Hugging Face token', 'CivitAI API key', 'Cloud API Keys']
    case 'engine': return [
      flags.gpuPicker ? 'Hardware (GPU picker)' : 'Hardware',
      'Unused models',
      ...(flags.builtinExpert ? ['LU Engine (expert)'] : []),
    ]
    case 'media': return [
      ...(flags.local ? ['Rendering'] : []),
      ...(flags.comfyui ? ['ComfyUI (Image & Video)', 'ComfyUI node packs'] : ['Local Media (Apple MLX)']),
    ]
    case 'permissions': return agent('Before a tool runs', ...(flags.desktop ? ['Commands'] : []), 'Allowed commands')
    case 'limits': return agent('Agent runs', 'Sub-agents')
    case 'computer': return agent('Computer control')
    case 'tools': return [
      ...agent('Skills', 'MCP Servers'),
      ...(flags.agentWorkflows ? ['Agent Workflows'] : []),
      ...agent('Tool list'),
    ]
    case 'search': return agent('Web search')
    case 'memory': return ['Memory', 'Personas']
    case 'coding': return agent('Coding Agent')
    case 'activity': return [
      ...agent('Agent mode'),
      ...(flags.agentMode && flags.desktop ? ['Watchers'] : []),
      ...agent('Changes by the agent'),
    ]
    case 'dictation': return ['Microphone and dictation']
    case 'read-aloud': return ['Read aloud']
    case 'voice-calls': return flags.local ? ['Voice calls'] : []
    case 'remote': return ['Remote Access']
    case 'local-api': return ['Local API']
  }
}

/** The pages of a group that have something to show under these conditions. */
export function pagesOf(tab: SettingsTab, flags: SettingsSectionFlags): SettingsPageId[] {
  return (SETTINGS_GROUPS.find((g) => g.id === tab)?.pages ?? []).filter((p) => sectionsFor(p, flags).length > 0)
}
