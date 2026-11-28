// W47 (3.1.4, Discord 18.11.2026): translate the text in a picture.
//
// No OCR and no chat model: an edit model that can write text (Qwen Image
// Edit on ComfyUI and on a Mac, the edit models of the cloud) repaints each
// text with its translation in the same place. LU only prepares the run, the
// Edit lane with the picture as source and this prompt; the user picks the
// model and starts it, as every other edit.

/** The languages the dialog lists first; any other is typed. */
export const TRANSLATE_LANGUAGES: readonly string[] = [
  'English', 'German', 'Spanish', 'French', 'Italian', 'Portuguese', 'Polish', 'Russian',
  'Turkish', 'Chinese (Simplified)', 'Japanese', 'Korean', 'Arabic', 'Hindi',
]

/** Longest language name kept. */
export const LANGUAGE_MAX = 40

/** A typed language made ready for the prompt, or null when nothing is left. */
export function cleanLanguage(raw: string): string | null {
  const clean = raw.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').slice(0, LANGUAGE_MAX).trim()
  return clean ? clean : null
}

/** The edit prompt for one language. */
export function translateTextPrompt(language: string): string {
  return `Translate all text in the image into ${language}. Put each translation where the original text is, in the same font, size, color and style. Keep everything else in the image unchanged.`
}
