/**
 * Die Navigationsstruktur der Einstellungen — als Daten, nicht als JSX.
 *
 * Warum es diese Datei gibt (Design-Audit D-S27 / D-S48): die Inhaltsspalte
 * stand auf `max-w-lg mx-auto` und schwebte damit in der Fenstermitte; nach
 * oben skalierte der Screen gar nicht, weil es nichts gab, was den gewonnenen
 * Platz benutzen konnte. Das Soll des Audits ist eine 200px-Rail links mit den
 * Sektionen und die Inhaltsspalte linksbuendig daneben. Eine Rail braucht eine
 * Liste — und diese Liste darf nicht neben dem JSX her leben, sonst zeigt sie
 * irgendwann auf Sektionen, die es nicht mehr gibt.
 *
 * Deshalb zwei Dinge hier:
 *
 *  1. `sectionAnchorId()` ist die EINE Ableitung Titel → Ankername. Die
 *     `<Section>`-Komponente setzt damit ihr `id`, die Rail baut damit ihr
 *     Sprungziel. Zwei Kopien derselben Slug-Regel waeren genau der Zustand,
 *     in dem ein Sprungziel still ins Leere zeigt.
 *
 *  2. `sectionsFor()` ist die Reihenfolge der Sektionen je Tab, abhaengig von
 *     denselben Bedingungen, die im JSX die Sektion ueberhaupt rendern. Die
 *     Bedingungen kommen als Flags herein, damit diese Funktion rein bleibt
 *     und geprueft werden kann, ohne die Plattform zu kennen.
 *
 * Gegen das Auseinanderlaufen von Liste und JSX steht eine Sperrklinke im
 * Test (`__tests__/settings-rail-und-rang.test.ts`): er liest die
 * `<Section title="…">`-Literale aus SettingsPage.tsx je Tab-Zweig und
 * vergleicht sie mit dem, was hier steht. Wer eine Sektion hinzufuegt und die
 * Rail vergisst, faellt dort durch.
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
  'Content policy': 'section.contentPolicy',
  'Cloud API Keys': 'section.cloudKeys',
  'Appearance': 'section.appearance',
  'Generation': 'section.generation',
  'Hardware (GPU picker)': 'section.hardwarePicker',
  'Hardware': 'section.hardware',
  'Import from other chatbots': 'section.import',
  'Chat Backup': 'section.backup',
  'Chat Reply Timeout': 'section.replyTimeout',
  'Image / Video Generation Timeouts': 'section.mediaTimeouts',
  'Pictures and Video from the Chat': 'section.chatMedia',
  'Privacy': 'section.privacy',
  'Onboarding': 'section.onboarding',
  'Updates': 'section.updates',
  'Troubleshoot': 'section.troubleshoot',
  'Providers': 'section.providers',
  'Unused models': 'section.unusedModels',
  'Storage': 'section.storage',
  'CivitAI API key': 'section.civitai',
  'Hugging Face token': 'section.hfToken',
  'LU Engine (expert)': 'section.engineExpert',
  'ComfyUI (Image & Video)': 'section.comfyui',
  'ComfyUI node packs': 'section.comfyNodes',
  'Local Media (Apple MLX)': 'section.mlx',
  'Personas': 'section.personas',
  'Memory': 'section.memory',
  'Agent Permissions': 'section.agentPermissions',
  'Changes by the agent': 'section.agentChanges',
  'Watchers': 'section.watchers',
  'Sub-agents': 'section.subAgents',
  'Skills': 'section.skills',
  'Allowed commands': 'section.allowedCommands',
  'Agent Workflows': 'section.agentWorkflows',
  'MCP Servers': 'section.mcp',
  'Coding Agent': 'section.codingAgent',
  'Search Provider': 'section.searchProvider',
  'Speech': 'section.speech',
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
  /**
   * `settings.appMode !== 'cloud' && !isMlxImageHost()` — die
   * ComfyUI-Zeitgrenzen. Zwei Bedingungen, nicht eine: im Cloud-Modus gelten
   * serverseitige Grenzen, und die MLX-Pipeline des Macs hat ihre eigene.
   * Diese Bedingung hat mich beim ersten Anlauf erwischt — die Rail bot einen
   * Sprung an, den der Inhalt nicht hatte. Der Beweis dafuer, dass die
   * Sperrklinke im Test noetig ist.
   */
  mediaTimeouts: boolean
  /** Issue 177: the chat reply timeout, for local backends only, so not in
   *  cloud mode. */
  chatTimeout: boolean
  /** `isTauri()`: watchers run in the desktop app only. */
  watchers: boolean
}

/**
 * Die Sektionen eines Tabs, in Renderreihenfolge. Leere Eintraege fallen
 * heraus, damit die Rail keine Sprungziele anbietet, die im Inhalt fehlen.
 */
export function sectionsFor(tab: SettingsTab, flags: SettingsSectionFlags): string[] {
  switch (tab) {
    case 'general':
      return [
        'LU Cloud Account',
        'Content policy',
        'Cloud API Keys',
        'Appearance',
        'Generation',
        flags.gpuPicker ? 'Hardware (GPU picker)' : 'Hardware',
        'Import from other chatbots',
        'Chat Backup',
        ...(flags.chatTimeout ? ['Chat Reply Timeout'] : []),
        ...(flags.mediaTimeouts ? ['Image / Video Generation Timeouts'] : []),
        // 3.0.8 (A2): local only, the same condition as the reply timeout.
        ...(flags.chatTimeout ? ['Pictures and Video from the Chat'] : []),
        'Privacy',
        'Onboarding',
        'Updates',
        'Troubleshoot',
      ]
    case 'backends':
      return [
        'Providers',
        'Unused models',
        'Storage',
        'CivitAI API key',
        'Hugging Face token',
        ...(flags.builtinExpert ? ['LU Engine (expert)'] : []),
        ...(flags.comfyui ? ['ComfyUI (Image & Video)', 'ComfyUI node packs'] : ['Local Media (Apple MLX)']),
      ]
    case 'agent':
      return [
        'Personas',
        'Memory',
        ...(flags.agentMode ? ['Agent Permissions'] : []),
        // C60 (3.1.0): what the agent changed in LU itself, with Undo.
        ...(flags.agentMode ? ['Changes by the agent'] : []),
        // Watchers: the notification when one ran (desktop app only).
        ...(flags.agentMode && flags.watchers ? ['Watchers'] : []),
        // Die Kappen fuer delegierte Agenten. Sie standen bis zum
        // 03.09.2026 unter General → Generation, zwischen Temperatur und
        // Auto-Compact; eine Persona suchte sie beim Agenten und fand sie
        // dort nicht. Ein delegierter Lauf hat keinen Zuschauer — das ist
        // ein anderer Gegenstand als die Werte des Zugs, vor dem man sitzt.
        ...(flags.agentMode ? ['Sub-agents', 'Skills', 'Allowed commands'] : []),
        ...(flags.agentWorkflows ? ['Agent Workflows'] : []),
        ...(flags.agentMode ? ['MCP Servers', 'Coding Agent', 'Search Provider'] : []),
      ]
    case 'voice-remote':
      return ['Speech', 'Remote Access', 'Local API']
  }
}
