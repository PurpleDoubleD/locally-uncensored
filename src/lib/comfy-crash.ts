/**
 * What the Create tab says when ComfyUI dies in the middle of a run (GH #368).
 *
 * The report: on a 6 GB card about every second edit run ended with
 * "ComfyUI stopped responding during generation", then "ComfyUI is not
 * running", and nothing said why or started it again. LU now asks the
 * backend how its ComfyUI ended (`comfyui_after_crash`, process.rs): out of
 * graphics memory, out of memory, a crash with its code, or just ended. The
 * backend starts it again at most twice in ten minutes.
 *
 * A run that took ComfyUI down would take it down again under the same
 * settings, so it is repeated only when the backend started ComfyUI with more
 * careful memory settings (`ComfyStopped.again`, comfy_careful.rs). Past the
 * last of those, what helps (a smaller model file, a smaller picture) is the
 * user's choice.
 */

/** How the backend reads an end of ComfyUI (comfy_exit.rs, ComfyExitKind). */
export type ComfyExitKind = 'graphicsMemory' | 'systemMemory' | 'killed' | 'crash' | 'ended'

/** The answer of `comfyui_after_crash`. */
export interface ComfyAfterCrash {
  /** exited: our ComfyUI ended. alive: it is there and silent. unknown: no end of ours. */
  state: 'exited' | 'alive' | 'unknown'
  exit?: {
    kind: ComfyExitKind; code?: string | null; line?: string | null
    /** The next start uses more careful memory settings (comfy_careful.rs). */
    careful?: boolean
  }
  restarted?: boolean
  /** The restart budget is used up. */
  limited?: boolean
  startError?: string | null
}

/** The sentence when LU cannot tell more. Kept word for word from before. */
export const COMFY_STOPPED = 'ComfyUI stopped responding during generation'

const SMALLER =
  'Pick a smaller version of this model (GGUF or fp8), make the picture smaller, or close other programs.'
const LOG_HINT = 'The ComfyUI log under Settings, General, Troubleshoot shows its last lines.'

function whatHappened(kind: ComfyExitKind, code: string | null | undefined): string {
  switch (kind) {
    case 'graphicsMemory':
      return 'ComfyUI ran out of graphics memory and closed.'
    case 'systemMemory':
      return 'ComfyUI ran out of memory and closed.'
    case 'killed':
      return 'The system closed ComfyUI, most often because memory ran out.'
    case 'crash':
      return code ? `ComfyUI crashed (error ${code}).` : 'ComfyUI crashed.'
    default:
      return 'ComfyUI closed during the run.'
  }
}

function whatNow(kind: ComfyExitKind): string {
  switch (kind) {
    case 'graphicsMemory':
    case 'systemMemory':
    case 'killed':
      return `This run needs more memory than is free. ${SMALLER}`
    case 'crash':
      return `With little graphics memory this often means the model is too big. ${SMALLER} ${LOG_HINT}`
    default:
      return LOG_HINT
  }
}

/** The whole line for the Create tab. */
export function comfyCrashText(answer: ComfyAfterCrash | null): string {
  if (!answer || answer.state !== 'exited' || !answer.exit) return COMFY_STOPPED
  const { kind, code, careful } = answer.exit
  const restart = answer.restarted
    ? careful ? 'LU is starting it again with safer memory settings.' : 'LU is starting it again.'
    : answer.limited
      ? 'It has now closed three times within ten minutes, so LU leaves it off for now. Create starts it again.'
      : answer.startError
        ? 'LU could not start it again. Settings, Pictures and video shows why.'
        : ''
  return [whatHappened(kind, code), restart, whatNow(kind)].filter(Boolean).join(' ')
}

/** `again`: ComfyUI is coming back with other settings, so the same run may
 *  now work. */
export class ComfyStopped extends Error {
  readonly again: boolean
  constructor(answer: ComfyAfterCrash | null) {
    super(comfyCrashText(answer))
    this.again = answer?.restarted === true && answer.exit?.careful === true
  }
}

/** One run is sent this often at most: as built, and once per careful step. */
export const RUN_TRIES = 3

/**
 * The error a run ends with when ComfyUI stopped answering. Asks the backend
 * how it ended (and lets it restart ComfyUI); without a backend, or when
 * asking fails, the old sentence.
 */
export async function comfyStoppedError(
  ask: () => Promise<ComfyAfterCrash | null>,
): Promise<ComfyStopped> {
  return new ComfyStopped(await ask().catch(() => null))
}
