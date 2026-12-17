// Camera and screen in a voice session (GitHub #237).
//
// While a session runs the user can switch on the camera or share the screen.
// Voice then sends one still with every turn: the newest picture goes to the
// voice loop on this machine when the user starts and when they stop
// speaking, and the voice loop hands it to the chat model with the words
// (resources/voice_loop/lu_voice_loop/sight.py). Nothing is recorded, nothing
// is written to disk and no still enters the chat record.
//
// The capture is opened only by a click of the user and is closed with the
// session, whatever ends it: Stop, an error, leaving the surface. A screen
// share the system ends (its own "Stop sharing") switches the source off too.

import { create } from 'zustand'
import { declaredVision, isVisionCompatible } from '../lib/model-compatibility'

export type SightKind = 'camera' | 'screen'

/** The long edge of a still. Enough to read text on a screen, small enough for a local model. */
export const SIGHT_MAX_EDGE = 1280
export const SIGHT_JPEG_QUALITY = 0.72

interface SightState {
  kind: SightKind | null
  /** The source that is being opened, while the system may still ask. */
  opening: SightKind | null
  stream: MediaStream | null
  /** The last time it could not be opened, in words for the user. */
  error: string | null
}

export const useVoiceSightStore = create<SightState>(() => ({ kind: null, opening: null, stream: null, error: null }))

/** The parts of the browser this needs. Passed in so the tests run without a camera. */
export interface SightMedia {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  getDisplayMedia?: (constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>
}

function browserMedia(): SightMedia {
  const devices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
  return {
    getUserMedia: devices?.getUserMedia ? (c) => devices.getUserMedia(c) : undefined,
    getDisplayMedia: devices?.getDisplayMedia ? (c) => devices.getDisplayMedia(c) : undefined,
  }
}

let media: SightMedia = browserMedia()
/** Tests only. */
export function setSightMedia(next: SightMedia | null): void {
  media = next ?? browserMedia()
}

/**
 * Whether the chat model takes pictures: what the app knows of the model
 * first, else its name. The same question the chat asks before it attaches
 * an image.
 */
export function modelSeesImages(name: string | null, meta: unknown): boolean {
  return declaredVision(meta) ?? isVisionCompatible(name)
}

/** Why a source cannot be switched on here, or null when it can. */
export function sightUnavailable(kind: SightKind, seesImages: boolean, from: SightMedia = media): string | null {
  if (!seesImages) return 'The chosen model cannot see pictures. Pick one that can, in Chat.'
  if (kind === 'camera' && !from.getUserMedia) return 'This system does not let LU use a camera.'
  if (kind === 'screen' && !from.getDisplayMedia) return 'This system does not let LU share the screen.'
  return null
}

/** A failed getUserMedia or getDisplayMedia, in words the user can act on. */
export function sightErrorText(kind: SightKind, error: unknown): string | null {
  const name = (error as { name?: string } | null)?.name ?? ''
  // The user closed the system's picker: nothing went wrong.
  if (kind === 'screen' && name === 'NotAllowedError' && /cancel|dismiss|denied by user/i.test(String((error as Error)?.message ?? ''))) return null
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return kind === 'camera'
      ? 'The camera is blocked for LU. Allow it in the privacy settings of your system.'
      : 'Screen sharing is blocked for LU. Allow screen recording for LU in the privacy settings of your system.'
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return kind === 'camera' ? 'No camera was found.' : 'No screen could be shared.'
  if (name === 'NotReadableError' || name === 'AbortError') return kind === 'camera' ? 'The camera is in use by another app.' : 'The screen could not be shared.'
  return kind === 'camera' ? 'The camera could not be opened.' : 'The screen could not be shared.'
}

// The element the stills are taken from. Not the preview: that one can be
// hidden or gone while the session still sends stills.
let source: HTMLVideoElement | null = null
// Each switch on gets a number. A source that opened after it was switched
// off again (the system asked, the user stopped meanwhile) is closed at once.
let generation = 0

function stopTracks(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) {
    try { track.stop() } catch { /* already stopped */ }
  }
}

/**
 * Switch a source on. Call it straight from the click: the system asks for
 * the camera or the screen only inside a user gesture.
 */
export async function startSight(kind: SightKind): Promise<boolean> {
  const mine = ++generation
  stopSight(false)
  generation = mine
  useVoiceSightStore.setState({ opening: kind, error: null })
  let stream: MediaStream
  try {
    stream = kind === 'camera'
      ? await media.getUserMedia!({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
      : await media.getDisplayMedia!({ video: true, audio: false })
  } catch (error) {
    if (mine === generation) useVoiceSightStore.setState({ opening: null, error: sightErrorText(kind, error) })
    return false
  }
  if (mine !== generation) {
    stopTracks(stream)
    return false
  }
  for (const track of stream.getVideoTracks()) {
    // The system's own "Stop sharing", or a camera that was unplugged.
    track.addEventListener('ended', () => { if (mine === generation) stopSight() })
  }
  if (typeof document !== 'undefined') {
    source = document.createElement('video')
    source.muted = true
    source.playsInline = true
    source.srcObject = stream
    void source.play?.()?.catch?.(() => {})
  }
  useVoiceSightStore.setState({ kind, opening: null, stream, error: null })
  return true
}

/** Switch the source off. Safe to call any time, as often as wanted. */
export function stopSight(clearError = true): void {
  generation++
  const { stream } = useVoiceSightStore.getState()
  stopTracks(stream)
  if (source) {
    source.pause?.()
    source.srcObject = null
    source = null
  }
  useVoiceSightStore.setState({ kind: null, opening: null, stream: null, ...(clearError ? { error: null } : {}) })
}

/** The size of a still for a picture of `width` x `height`. */
export function stillSize(width: number, height: number, maxEdge = SIGHT_MAX_EDGE): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height, 1))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** The newest picture of the source as a JPEG data URL, or null when there is none yet. */
export function grabStill(): string | null {
  const video = source
  if (!video || !useVoiceSightStore.getState().kind) return null
  if (!video.videoWidth || !video.videoHeight) return null
  const { width, height } = stillSize(video.videoWidth, video.videoHeight)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return null
  context.drawImage(video, 0, 0, width, height)
  try {
    return canvas.toDataURL('image/jpeg', SIGHT_JPEG_QUALITY)
  } catch {
    return null
  }
}

/**
 * The client message for the voice loop: the newest still, or none. Without a
 * model that sees images nothing is ever sent, whatever is switched on.
 */
export function sightMessage(seesImages: boolean, grab: () => string | null = grabStill): { kind: SightKind | null; image: string | null } {
  const kind = useVoiceSightStore.getState().kind
  if (!seesImages || !kind) return { kind: null, image: null }
  return { kind, image: grab() }
}
