import type { CreateBackend, CreateIntent } from '../../../stores/createStore'
import { swapLocalModels } from '../../../lib/create/swap-local'
import { runnableVideoLaneModels, sceneLaneModels, type ClassifiedModel } from '../../../api/comfyui'
import { imageLaneModels } from '../../../lib/image-engines'
import type { IntentMeta } from './intents'
import type { StageAnswer } from '../../../lib/create/stage-answers'

/**
 * Wann die Buehne statt eines Motivs die Einrichtungskarte zeigt.
 *
 * Die Regel stand bis 2.6.7 nur inline in `Stage.tsx`. Sie steht jetzt hier,
 * weil ZWEI Stellen sie brauchen: die Buehne, die die Karte zeigt, und die
 * Kopfzeile in `CreateExperimental.tsx`, die ihren roten Balken zurueckhalten
 * muss, solange die Karte dieselbe Lage bereits vollstaendig erklaert.
 *
 * Der Befund dahinter (nachgestellt am 01.09.2026, Chromium 149): Balken und
 * Karte standen 40 px uebereinander und sagten dasselbe zweimal, mit
 * unterschiedlichem Ausgang.
 *
 *   Mac    Balken: „The local image engine is not set up on this Mac yet —
 *                   a one-time setup is needed before local generation works."
 *          Karte:  „Local image generation needs a one-time setup" + Knopf
 *          → derselbe Satz zweimal, einmal als roter Alarm mit Warndreieck,
 *            einmal als ruhiges Angebot mit „Download & install".
 *
 *   Windows Balken: „ComfyUI is not running. Start it from Settings or wait
 *                   for auto-start."
 *          Karte:  „This sets up everything for a fully local run: ComfyUI
 *                   itself if it's missing, plus …" + Knopf
 *          → hier zeigen die beiden AUSEINANDER: der Balken schickt in die
 *            Einstellungen oder ans Warten, die Karte direkt darunter hat den
 *            Knopf, der es erledigt.
 *
 * Beide Texte liegen ausserhalb dieses Pakets (`hooks/useCreate.ts` bzw. die
 * COPY-Tabellen in `Stage.tsx`), und keiner von beiden ist fuer sich genommen
 * falsch — falsch ist, dass sie gleichzeitig sprechen. Deshalb wird hier nicht
 * umformuliert, sondern entschieden, WER spricht: solange die Karte da ist,
 * gehoert ihr die Buehne allein. Echte Laufzeitfehler (`error`, mit
 * Schliesskreuz) bleiben davon unberuehrt — sie beschreiben etwas, das die
 * Karte nicht erklaert.
 *
 * Rein und ohne React, damit die Regel genau einmal existiert und geprueft
 * werden kann, ohne einen Renderer zu brauchen.
 */
export interface StageGateInput {
  backend: CreateBackend
  /** `meta.requiresModels` der aktuellen Spur (undefined = braucht keine). */
  requiresModels: IntentMeta['requiresModels']
  /** MLX-Mac: welche Gattungen dort nicht eingerichtet sind. null = kein Mac. */
  mlxMissing: { image: boolean; video: boolean } | null
  /** ComfyUI-Sonde: null solange sie laeuft. */
  connected: boolean | null
  /** Ein ComfyUI-Prozess laeuft, hat den Port aber noch nicht gebunden
   *  (comfyui_status.starting). Gegenprobe 02.10.2026: in genau diesem Fenster
   *  sagte die Sonde `false`, und die Buehne bot einen 6,5-GB-Download an,
   *  waehrend oben "ComfyUI is starting up." stand und die Modelle laengst da
   *  waren. Ein Klick haette Juggernaut ein zweites Mal geladen. */
  comfyStarting?: boolean | null
  modelsLoaded: boolean
  /** Wie viele Modelle diese Spur tatsaechlich anbieten kann. */
  laneModelCount: number
  /** This host answers from MLX: `mlxMissing === null` means "not read yet". */
  mlxHost?: boolean
  /** The model list failed for good: no answer is coming, so nothing waits. */
  modelsFailed?: boolean
}

/**
 * `true`, wenn die Buehne fuer diese Spur die Einrichtungskarte zeigt.
 *
 * Die drei Faelle, unveraendert aus Stage.tsx uebernommen:
 *   • Mac (mlxMissing gesetzt): die Gattung ist dort nicht eingerichtet,
 *     oder die Videospur hat kein Modell, das sie fahren kann.
 *   • Windows/Linux, ComfyUI nicht erreichbar: derselbe Knopf installiert es.
 *   • Windows/Linux, ComfyUI da, Sonde fertig, aber die Spur hat kein Modell.
 * `connected === null` (Sonde laeuft noch) oeffnet nichts — sonst blitzte die
 * Karte bei jedem Start kurz auf.
 */
export function stageShowsSetupCard(i: StageGateInput): boolean {
  return stageSetupAnswer(i) === 'setup'
}

/**
 * The same rule with its third answer: `unknown` while the probe that decides
 * it is still out. The stage then shows no card and no work surface it might
 * have to take back (lib/create/stage-answers).
 */
export function stageSetupAnswer(i: StageGateInput): StageAnswer {
  if (i.backend !== 'local' || !i.requiresModels) return 'ready'
  if (i.mlxHost && i.mlxMissing === null) return 'unknown'
  // Die Videospur zaehlt auch auf dem Mac ueber die Spur und nicht ueber die
  // rohe Liste: ein Mac, dessen einziges Videomodell ein Startbild braucht
  // (Wan 2.2 I2V), hat fuer Text zu Video keines, und die Spur stand sonst
  // leer da, ohne Karte und mit einer Auswahl ohne Eintrag.
  const macMissing =
    i.backend === 'local' && !!i.mlxMissing &&
    (i.requiresModels === 'image' ? i.mlxMissing.image
      : i.requiresModels === 'video' ? i.mlxMissing.video || (i.modelsLoaded && i.laneModelCount === 0)
        // Motion Control (3.0.8): the tab is there while an LTX-2.3 pack is,
        // and its list stays empty until the LoRA is installed.
        : i.requiresModels === 'motion' ? i.modelsLoaded && i.laneModelCount === 0
          : false)
  if (macMissing) return 'setup'
  if (i.mlxMissing !== null) {
    // A Mac with neither image nor video never sets modelsLoaded.
    const listed = i.modelsLoaded || (i.mlxMissing.image && i.mlxMissing.video)
    return !listed && (i.requiresModels === 'video' || i.requiresModels === 'motion') ? 'unknown' : 'ready'
  }
  if (i.connected === null) return 'unknown'
  if (i.connected === false) return i.comfyStarting === null || i.comfyStarting === true ? 'unknown' : 'setup'
  if (!i.modelsLoaded) return i.modelsFailed ? 'ready' : 'unknown'
  return i.laneModelCount === 0 ? 'setup' : 'ready'
}

/**
 * Wie viele Modelle die Spur dieses Intents anbieten kann.
 *
 * Steht hier und nicht in den Komponenten, weil BEIDE Aufrufer von
 * `stageShowsSetupCard` dieselbe Zahl brauchen und eine zweite Abschrift der
 * Zuordnung genau die Drift waere, gegen die die Funktion daneben gebaut ist.
 *
 * Die Videospur zaehlt ueber `videoLaneModels` und nicht ueber die rohe Liste:
 * SVD und FramePack koennen nur Bild-zu-Video, eine Kiste mit SVD als einzigem
 * Videomodell kam so durch eine blosse Laengenpruefung und bekam nie das
 * Starterpaket angeboten, waehrend die T2V-Auswahl daneben „No matches" zeigte
 * (2026-08-01).
 */
export function laneModelCount(
  intent: CreateIntent,
  requiresModels: IntentMeta['requiresModels'],
  lists: {
    image: unknown[]
    video: unknown[]
    audio: unknown[]
    lipsync: unknown[]
    motion: unknown[]
    /** Enhance Image: the files in models/upscale_models. Optional so the
     *  callers that never ask about it (the Mac setup gate) can leave it out. */
    upscale?: unknown[]
  },
): number {
  if (!requiresModels) return 0
  if (requiresModels === 'video') return runnableVideoLaneModels(lists.video as never, intent).length
  // Dasselbe fuer Edit auf dem Mac: dort zaehlen nur die Modelle, die ein Bild
  // nehmen. Eine ComfyUI-Liste bleibt, wie sie ist.
  if (requiresModels === 'image') return imageLaneModels(lists.image as never, intent).length
  // Swap runs on the Animate models of the motion list only (VACE cannot keep
  // the scene around a person), so a box with VACE alone gets the download.
  if (intent === 'swap_character') return swapLocalModels(lists.motion as never).length
  // Scene to Video counts only the VACE files of the Motion list: with only
  // Wan Animate there, the Stage offers the VACE download.
  if (intent === 'scene') return sceneLaneModels((lists.motion ?? []) as never).length
  return (lists[requiresModels] ?? []).length
}

/**
 * W75 (Discord help-18, 24.11.2026): the installed video models that run under
 * Animate but not on the Video tab, such as Wan 2.2 I2V. With only these the
 * Video tab offers a download, and the model seems to be gone.
 */
export function animateOnlyVideoModels(list: ClassifiedModel[]): ClassifiedModel[] {
  const here = new Set(runnableVideoLaneModels(list, 'video').map((m) => m.name))
  return runnableVideoLaneModels(list, 'animate').filter((m) => !here.has(m.name))
}

/** The line the Video tab's setup card says about them, or null. */
export function animateOnlyLine(models: ClassifiedModel[]): string | null {
  if (models.length === 0) return null
  if (models.length > 1) return `${models.length} of your video models make a video from a picture, so they are under Animate.`
  const name = (models[0].name.split(/[\\/]/).pop() ?? models[0].name).replace(/\.(safetensors|gguf|ckpt|pt)$/i, '')
  return `${name} makes a video from a picture, so it is under Animate.`
}
