// Welche Studio-Modelle welche Create-Unterkategorie fahren.
//
// Blattdatei ohne eigene Abhaengigkeiten ausser der Registrierung, damit sowohl
// cloud-models.ts (Waehler und Op-Aufloesung) als auch preset-models.ts (Rollen
// der Preset-Schritte) dieselbe Quelle lesen. Stuende die Regel in beiden, wuerde
// der Waehler irgendwann ein Modell zeigen, das der Start dann umbiegt.
//
// Deklarierte Listen sind Absicht, keine Vermutung: wo sich ein Modell nicht aus
// seinen Eingaben ablesen laesst (Bearbeiten und Verlaengern lesen beide ein
// Video plus Text), steht seine Id hier ausdruecklich.

import { STUDIO_MODELS, studioSchema } from './studio-contract'

/** Die Job-Parameter, ohne die dieses Modell nicht starten kann, sortiert. */
export function studioRequiredParams(id: string): string[] {
  const required = studioSchema(id).required ?? []
  return Object.entries(STUDIO_MODELS[id].inputs)
    .filter(([field]) => required.includes(field))
    .map(([, key]) => key)
    .sort()
}

function ids(match: (id: string, m: (typeof STUDIO_MODELS)[string]) => boolean): string[] {
  return Object.entries(STUDIO_MODELS).filter(([id, m]) => match(id, m)).map(([id]) => id)
}

/** Text zu Bild: ein Bild aus Worten, keine Eingabedatei. Ein Studio-Zwilling
 *  (`sourceModel`) steht schon unter seinem klassischen Namen im Waehler. */
export function studioTextToImage(): string[] {
  return ids((_, m) => m.kind === 'image' && !Object.keys(m.inputs).length && !m.sourceModel)
}

/** Text zu Video: ein Clip aus Worten, keine Eingabedatei. */
export function studioTextToVideo(): string[] {
  return ids((_, m) => m.kind === 'video' && !Object.keys(m.inputs).length)
}

/** Bild zu Video: genau ein Standbild geht hinein, sonst nichts Pflicht. */
export function studioImageToVideo(): string[] {
  return ids((id, m) => m.kind === 'video' && studioRequiredParams(id).join() === 'source_path')
}

/** Referenz zu Video: das Schema nennt Referenzbilder, aber nicht als Pflicht.
 *  Das Standbild der Oberflaeche geht als erste Referenz hinein; ohne Bild
 *  startet der Lauf nicht (studioStartParams). */
export function studioReferenceVideo(): string[] {
  return ids(isReferenceVideo)
}

function isReferenceVideo(id: string): boolean {
  const m = STUDIO_MODELS[id]
  return m?.kind === 'video' && Object.values(m.inputs).includes('image_paths') && !studioRequiredParams(id).length
}

/** The job parameters LU asks for before a run starts. A163 (20.12.2026): the
 *  schema of a reference model calls its pictures optional, so four runs went
 *  out without one and the service refused each. Without a picture such a run
 *  has nothing to refer to, so here the first picture is required, on every
 *  reference model. studioRequiredParams stays what the schema says: the
 *  pickers sort the models by it. */
export function studioStartParams(id: string): string[] {
  return isReferenceVideo(id) ? ['image_paths'] : studioRequiredParams(id)
}

/** Bildbearbeitung per Anweisung, ohne Maske. Das Standbild der Oberflaeche geht
 *  hinein, kein Pinsel noetig. */
export const STUDIO_EDIT_MODELS: readonly string[] = [
  'minimax-h3-edit', 'qwen-image-3-edit', 'seedream-5-edit', 'qwen-image-2.1-edit', 'flux-3-klein-edit',
  // 29.10.2026 (W3): die geschlossenen Spitzenmodelle, wo der Anbieter einen
  // Bearbeiten-Weg hat. Midjourney und Recraft haben keinen.
  'gpt-image-2-edit', 'nano-banana-pro-edit', 'flux-2-max-edit', 'grok-imagine-quality-edit', 'kling-image-o3-edit',
  // 24.11.2026: Seedream 5.5 (offen, das Bearbeiten zum Bildmodell oben im
  // Waehler) und Kling Image 4.0, beide bis zehn Bilder.
  'seedream-5.5-edit', 'kling-4-image-edit',
  // 14.12.2026: die neuen Versionen mit Bearbeiten-Weg.
  'nano-banana-3-edit', 'flux-3.1-image-edit', 'gpt-image-2.6-sunburst-edit', 'gpt-image-2.6-flare-edit',
  // 14.12.2026, zweite Medienstrecke: Qwen Edit, offen, bis drei Bilder, etwa
  // ein Megapixel, der billigste offene Editor (0,04 $ je Bild).
  'qwen-edit',
]

// 3D (13.11.2026, Create bekommt 3D). Die drei Wege lesen sich aus den
// Eingaben ab: kein Eingang heisst Text, ein Bild (`source_path`) oder eine
// Liste, die schon mit einem Bild startet, heisst Bild, eine Liste, die
// mindestens zwei Ansichten verlangt, heisst Mehransicht.
function minViews(id: string): number {
  const m = STUDIO_MODELS[id]
  const field = Object.entries(m.inputs).find(([, key]) => key === 'image_paths')?.[0]
  return field ? studioSchema(id).properties?.[field]?.minItems ?? 1 : 0
}

/** Text zu 3D: ein Modell aus Worten, keine Eingabedatei. */
export function studioMeshText(): string[] {
  return ids((_, m) => m.kind === '3d' && !Object.keys(m.inputs).length)
}

/** Bild zu 3D: ein Bild reicht. Ein Modell mit Bildliste, das schon ein Bild
 *  nimmt (Rodin, bis fuenf), steht hier und nimmt die weiteren Seiten dazu. */
export function studioMeshImage(): string[] {
  return ids((id, m) => m.kind === '3d' && Object.keys(m.inputs).length > 0
    && (Object.values(m.inputs).includes('source_path') || minViews(id) === 1))
}

/** Mehransicht zu 3D: mindestens zwei Ansichten desselben Gegenstands. */
export function studioMeshViews(): string[] {
  return ids((id, m) => m.kind === '3d' && minViews(id) >= 2)
}
