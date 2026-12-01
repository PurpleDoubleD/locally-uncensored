/**
 * The name a person reads for one of the tools through which LU runs itself.
 *
 * The internal names (`lu_service`, `lu_models`, ...) stay as they are: models,
 * tests and cache lists depend on them. Only what the chat row and the phone
 * show changes. Read as words they came out as "Lu service"; the name is LU,
 * both letters capital, wherever it shows.
 *
 * Plain strings rather than the constants in settings-tool-names.ts, which pull
 * in the settings catalog; a test keeps the two in step.
 */
export const LU_TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  lu_service: 'LU Service',
  lu_models: 'LU Models',
  lu_download: 'LU Download',
  lu_open_settings: 'LU Open Settings',
}

/** "lu" as a word is always "LU": "Lu service" → "LU service". */
export function upperLu(text: string): string {
  return text.replace(/\blu\b/gi, 'LU')
}
