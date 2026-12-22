import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { soundWayShown } from '../../../lib/local-speech'
import { motion, AnimatePresence } from 'framer-motion'
import { Sparkles, X, SlidersHorizontal, Square, Upload, Workflow } from 'lucide-react'
import { isMlxImageHost, MAC_UPSCALE_FACTORS, type MacUpscaleFactor } from '../../../api/mlx-image'
import { laneImageModel, runsAtOwnSampling } from '../../../lib/image-engines'
import { MLX_VIDEO_MIN_FRAMES, mlxFramesOnGrid, mlxVideoLaneEntry, mlxVideoMaxFrames, mlxTalking } from '../../../api/mlx-video'
import { useMacMemoryGb } from '../../../lib/mac-memory'
import { applyAspect } from '../../../lib/create-resolution'
import { useCreateStore, MODEL_TYPE_DEFAULTS, EDIT_MAX_DENOISE, imageQualityLadder, type ImageQuality } from '../../../stores/createStore'
import { classifyModel, resolveLocalOpPick } from '../../../api/comfyui'
import { readsEditStrength, EDIT_STRENGTH_HINT, EDIT_DENOISE_HINT } from '../../../lib/edit-references'
import { useCreateExp } from './CreateContext'
import { intentToJob, quotaCostKind } from '../../../lib/render/cloud-jobs'
import { meterState } from '../../../lib/render/credits-meter'
import { runImageCount } from '../../../lib/render/image-count'
import { useCloudCatalogStore, cloudModelById, defaultCloudModel, editNeedsMask, modelForOp, runCredits, lengthCredits, lengthPrice, videoPickOffLane } from '../../../stores/cloudCatalogStore'
import { createRunModel, intentRequiredInputs, isStudioModel, studioIntentOf } from '../../../lib/render/create-studio'
import { STUDIO_MODELS } from '../../../lib/render/studio-contract'
import { swapBilledPhotos, swapPricedSeconds, swapShortCredits } from '../../../lib/render/swap'
import { swapReady } from '../../../lib/create/swap-run'
import { HubActionRow } from './hub/HubActionRow'
import { SceneVideoButton } from './SceneControls'
import { sceneClipSeconds, sceneFixedOptions, sceneLocalProblem, sceneProblem, sceneReadsFrame } from '../../../lib/render/scene'
import { sceneFrameFor } from '../../../lib/create/scene-frame'
import { useHubRun } from './hub/hubRun'
import { ACTION_LABEL, actionOfIntent } from '../../../lib/create/character-hub'
import { mediaRefFrom } from './mediaRef'
import { swapConfirmedFrame } from '../../../lib/create/swap-frame'
import { soundApplies, soundInputError } from '../../../lib/render/sound'
import { useCharacterHubReleased } from '../../../lib/create/character-hub-release'
import { effectiveVideoDurations, snapToVideoDuration } from '../../../lib/render/video-duration'
import { mediaSeconds, useStudioPrice } from './useStudioPrice'
import { getJob } from '../../../api/cloud/jobs'
import { INTENT_MAP, intentNeedsSource, intentTakesOptionalPrompt, intentTakesPrompt } from './intents'
import { MUSIC_PLACEHOLDER, musicText } from '../../../lib/render/music-ui'
import { subscribeInstallRuns, getInstallRun } from '../../../lib/model-install-runs'
import { useWorkflowStore, shouldShowManagerNotice } from '../../../stores/workflowStore'
import { isInputHint, missingSourceHint, noPromptHint, shouldShowLaneHint } from './laneHint'
import { stageShowsSetupCard, laneModelCount } from './stageGate'
import { localUpscaleReady } from '../../../lib/local-upscale'
import { UpscaleSizeControls } from './UpscaleSizeControls'
import { frameRangeFor, framesOnRange } from '../../../lib/video-length'
import { needsMaskFor } from './maskGate'
import { useLocalEditMask } from './useLocalEditMask'
import { MASK_PROMPT_PLACEHOLDER } from '../../../lib/local-edit-mask'
import { ModelChip } from './ModelChip'
import { MOTION_OWN_WORKFLOW_NOTE, useMotionOwnWorkflow } from './motionWorkflow'
import { ImageCountChip } from './ImageCountChip'
import { CharacterChip, CharacterNote, characterMakesStart } from './CharacterChip'
import { CastPanel } from './CastPanel'
import { PromptHistory } from './PromptHistory'
import { PromptAssistant } from './PromptAssistant'
import { SpecialControls } from './SpecialIntentControls'
import { ThreeDControls } from './ThreeDControls'
import { threeDControlFacts } from '../../../lib/three/three-d-models'
import { isPictureFirstRun, pictureStepCredits } from '../../../lib/three/picture-first'
import { CreditsMeter } from './CreditsMeter'
import { Button } from '../ui/Button'
import { PromptField } from '../ui/PromptField'
import { Segmented } from '../ui/Segmented'
import { Slider } from '../ui/Slider'
import { Tooltip } from '../ui/Tooltip'
import { cn } from '../ui/cn'
import { foreignRun, foreignRunLine } from '../../../lib/foreign-run'
import { offLaneVideoLine } from './laneHint'
import { laneVideoSwapLine } from '../../../lib/frame-refs'
import { localModelLabel } from '../../../lib/local-model-name'

interface Props {
  onOpenAdvanced: () => void
  onOpenWorkflows: () => void
  /** The Character tab (David, 16.11.2026). The window is this same one, at
   *  the same place and width. Over it stands the row of the tab (Image,
   *  Swap, Motion, Talk); in it only the text field, an upload where the
   *  action takes a video, the settings and Create. Everything else of the
   *  tab is in the settings (AdvancedDrawer) or in the area above. */
  hub?: boolean
}

/** What the disabled Create says while the Stage offers the Mac's setup. */
const MAC_SETUP_FIRST = 'Set this up first: Download & install, above.'

/** What the disabled Create says while local Enhance has no upscale model. */
const UPSCALE_MODEL_FIRST = 'Get the upscale model first: Download & install, above.'

/** The tabs where the workflow button names itself: the video tabs and
 *  Motion Control, where a workflow of the user's own replaces LU's graph. */
const OWN_WORKFLOW_INTENTS: ReadonlySet<string> = new Set(['video', 'animate', 'motion'])

/** The negative field grows less far than the prompt: both open at once
 *  must still leave the stage its room (PROMPT_FIELD_MAX). */
const NEGATIVE_FIELD_MAX = 'min(120px, calc(9vh / var(--ui-scale, 1)))'

/** The prompt field of the Mac's local Edit tab. See the placeholder below. */
const MAC_EDIT_PLACEHOLDER = 'Describe what to change in this image. Paint a mask to change only that area…'

export function Composer({ onOpenAdvanced, onOpenWorkflows, hub = false }: Props) {
  const intent = useCreateStore((s) => s.intent())
  const meta = INTENT_MAP[intent]
  const prompt = useCreateStore((s) => s.prompt)
  const setPrompt = useCreateStore((s) => s.setPrompt)
  const negativePrompt = useCreateStore((s) => s.negativePrompt)
  const setNegativePrompt = useCreateStore((s) => s.setNegativePrompt)
  const showNegative = useCreateStore((s) => s.showNegative)
  const toggleNegative = useCreateStore((s) => s.toggleNegative)
  const source = useCreateStore((s) => s.source)
  const mask = useCreateStore((s) => s.mask)
  // A batch over several source images counts as one run in flight, also in
  // the short gap between two of its images: the button stays Cancel.
  // A run of another tab: no Cancel here, Create waits (foreign-run.ts).
  const otherTabRun = useCreateStore(foreignRun)
  const isGenerating = useCreateStore((s) => (s.isGenerating && foreignRun(s) === null) || s.batchRun !== null || s.sceneRun !== null)
  const backend = useCreateStore((s) => s.backend)
  const trainKind = useCreateStore((s) => s.trainKind)
  const targetResolution = useCreateStore((s) => s.targetResolution)
  const setTargetResolution = useCreateStore((s) => s.setTargetResolution)
  const upscaleModelCount = useCreateStore((s) => s.upscaleModelList.length)
  // Enhance Image on a Mac runs SeedVR2, which takes a factor and nothing
  // else from Create (commands/mlx.rs mlx_upscale).
  const macUpscaleScale = useCreateStore((s) => s.macUpscaleScale)
  const setMacUpscaleScale = useCreateStore((s) => s.setMacUpscaleScale)
  const macUpscale = backend === 'local' && isMlxImageHost()
  const cloudImageModel = useCreateStore((s) => s.cloudImageModel)
  const cloudVideoModel = useCreateStore((s) => s.cloudVideoModel)
  const cloudOpModel = useCreateStore((s) => s.cloudOpModel)
  const cloudStudioOptions = useCreateStore((s) => s.cloudStudioOptions)
  const frames = useCreateStore((s) => s.frames)
  const fps = useCreateStore((s) => s.fps)
  // 2.5.8 specialized-intent inputs (readiness for the Create button).
  const characterTab = useCreateStore((s) => s.characterTab)
  const trainImages = useCreateStore((s) => s.trainImages)
  const selectedCharacter = useCreateStore((s) => s.selectedCharacter)
  const audioInput = useCreateStore((s) => s.audioInput)
  const voiceFromJob = useCreateStore((s) => s.voiceFromJob)
  const videoInput = useCreateStore((s) => s.videoInput)
  const extendSource = useCreateStore((s) => s.extendSource)
  const musicDuration = useCreateStore((s) => s.musicDuration)
  // Swap Character: the people, the chosen length and the consent.
  const swapFigures = useCreateStore((s) => s.swapFigures)
  const swapSeconds = useCreateStore((s) => s.swapSeconds)
  const swapConsent = useCreateStore((s) => s.swapConsent)
  // SCAIL 2 and Kling: the video starts only on the confirmed first frame,
  // and only while it fits video, photos and marks.
  const swapBuilt = useCreateStore((s) => s.swapBuilt)
  const managerNoticeSeen = useWorkflowStore((s) => s.managerNoticeSeen)
  const { generate, cancel, quota, mlxMissing, modelsLoaded } = useCreateExp()
  const imageModels = useCreateStore((s) => s.imageModelList)
  const videoModels = useCreateStore((s) => s.videoModelList)
  // Motion Control's list: on a Mac it stays empty until its LoRA is in.
  const motionModels = useCreateStore((s) => s.motionModelList)
  const videoModel = useCreateStore((s) => s.videoModel)
  // Der Katalog kommt vom Server und kann nach dem ersten Zeichnen eintreffen:
  // die Waehler und die Studio-Wahl unten lesen ihn, also zeichnet dieser
  // Abonnent den Composer neu, sobald er sich aendert.
  useCloudCatalogStore((s) => s.models)

  // The Create button turns into Cancel in place — a double-click's second
  // press would instantly cancel the run it just started. Ignore cancel
  // presses in the first 400ms after starting.
  const startedAt = useRef(0)
  const guardedGenerate = useCallback(() => {
    startedAt.current = Date.now()
    generate()
  }, [generate])
  const guardedCancel = useCallback(() => {
    if (Date.now() - startedAt.current < 400) return
    cancel()
  }, [cancel])

  // Single-purpose endpoints (cutout/upscale/eraser): no prompt, no
  // generation knobs, no model choice — just the input (+ mask/resolution).
  const isUtility = meta.id === 'removebg' || meta.id === 'upscale' || meta.id === 'eraser'
  // 2.5.8 categories with their own composer surfaces + input contracts.
  const special =
    intent === 'character' || intent === 'lipsync' || intent === 'music' ||
    intent === 'extend' || intent === 'motion' || intent === 'swap_character' || intent === 'sound'
  // Sound (3.1.4) runs no model of Create's: no picker, no count, no
  // advanced settings, no character, no negative prompt.
  const soundTab = intent === 'sound'
  const swap = intent === 'swap_character'
  // Scene to Video (3.1.3): its inputs are the scene video and the own first
  // frame (SceneStage); the clip sets length and size (lib/render/scene.ts).
  const sceneTab = intent === 'scene'
  const scene = useCreateStore((s) => s.scene)
  const characterUse = intent === 'character' && characterTab === 'use'
  const threeDWay = useCreateStore((s) => s.threeDWay)
  const needsSource = intentNeedsSource(intent, threeDWay)
  let { kind: intentKind, op: intentOp } = intentToJob(intent)
  if (characterUse) {
    // The use-surface is a plain image generate with the character attached.
    intentKind = 'image'
    intentOp = 'generate'
  }
  // The prompt field shows wherever the run consumes one — that's the meta
  // flag, plus Character-Studio's use-surface (train has no prompt), plus
  // Motion Control on the local lanes, whose prompt may stay empty.
  // Add Sound (Sound tab on a Mac): the field says what should be heard and
  // may stay empty, the picture decides then.
  const soundWay = useCreateStore((s) => s.soundWay)
  const addSound = intent === 'sound' && soundWayShown(soundWay, isMlxImageHost()) === 'video'
  const soundEdit = intent === 'sound' && soundWayShown(soundWay, isMlxImageHost()) === 'edit'
  const soundClip = useCreateStore((s) => s.soundClip)
  const soundAddReady = useCreateStore((s) => s.soundAddReady)
  const optionalPrompt = intentTakesOptionalPrompt(intent, backend) || addSound
  const needPrompt = intentTakesPrompt(intent, characterUse, threeDWay) || optionalPrompt
  // Gate on the exact run's cost (model + op + clip length), the same figure
  // the CreditsMeter shows — quota.costs[kind] is only the tier's
  // representative per-kind number and would mis-gate utility ops / pricier
  // models.
  // Studio-Spur (Portplan Abschnitt 3d): ein DRITTER Zweig, strikt hinter
  // `backend === 'cloud'`. Die Rollen-Absichten (lipsync/music/extend/motion/
  // video_upscale, intentRoles(intent)) fahren ein Studio-Modell aus ihrer Rolle;
  // seit 02.10.2026 koennen auch Image, Edit, Video und Animate eines fahren
  // (Web-Paritaet), die Wahl kommt dort durch modelForOp. character-use bleibt
  // bei seiner festen -lora-Familie (resolveCharacterModel) und ruehrt Studio
  // nie an. Auf der lokalen Spur ist `studioPick` immer undefined, und
  // ausschliesslich das haelt useStudioPrice unten von jedem Netzabruf ab.
  // Dieselbe Aufloesung wie Zaehler, Speicher und Start (createRunModel): eine
  // Wahl, die die Unterkategorie nicht fahren kann, rechnet hier als das Modell,
  // das wirklich laeuft. Rollen-Absichten behalten ihre Wahl.
  const runModel = createRunModel(
    studioIntentOf(intent, threeDWay),
    { image: cloudImageModel, video: cloudVideoModel, op: cloudOpModel },
    characterUse ? selectedCharacter?.family ?? '' : undefined,
  )
  // A Studio pick runs on its own schema-driven endpoint (studioBaseCredits /
  // studioQuote), not on the classic per-kind picker's kind.
  const studioPick = backend === 'cloud' && !characterUse && isStudioModel(runModel) ? runModel : undefined
  const runKind = studioPick ? STUDIO_MODELS[studioPick].kind : intentKind
  const runSeconds =
    intentOp === 'music'
      ? musicDuration
      : runKind === 'video' && !studioPick && (intentOp === 'generate' || intentOp === 'animate') && fps > 0
        ? frames / fps
        : undefined
  // Die im Browser gemessene Laenge einer angehaengten Datei, gebraucht nur von den
  // Modellen, die danach abrechnen (studio-contract.ts, price.mode 'input'/'both');
  // useStudioPrice ruft dafuer nichts ab, solange sie fehlt.
  // Ein klassisches Modell, das der Anbieter nach der Laenge der Eingabe
  // abrechnet (credits.length im Katalog des Servers). Ein Lip-Sync-Modell
  // kann nach dem Clip statt nach der Tonspur rechnen, dann wird der Clip
  // gemessen.
  const lengthRate = backend === 'cloud' && !studioPick ? lengthPrice(runModel, intentOp) : undefined
  const mediaUrl =
    intent === 'lipsync' ? (lengthRate?.basis === 'video' ? videoInput?.url : audioInput?.url)
      : intent === 'motion' || swap || sceneTab ? videoInput?.url
        : intent === 'extend' ? extendSource?.url
          : undefined
  const mediaKind = intent === 'lipsync' && lengthRate?.basis !== 'video' ? ('audio' as const) : ('video' as const)
  // Measured async only, and only into state the async callback itself
  // writes. Resetting synchronously inside the effect body (setState right
  // where mediaUrl is falsy) is exactly the cascading-render pattern the
  // set-state-in-effect rule flags. Keying the derived value off `mediaUrl`
  // clears it for free the moment the source changes or disappears.
  const [measured, setMeasured] = useState<{ url: string; seconds: number | undefined } | null>(null)
  useEffect(() => {
    let alive = true
    // Review A kleiner Punkt 2: this number only feeds useStudioPrice, which
    // itself already no-ops off the cloud track (`studioPick` is undefined
    // there). Gating here too means a local lipsync/motion/extend attach
    // never spins up an <audio>/<video> element and an 8s measuring timer
    // for a number nobody reads.
    if (backend !== 'cloud' || !mediaUrl) return
    void mediaSeconds(mediaUrl, mediaKind).then((v) => { if (alive) setMeasured({ url: mediaUrl, seconds: v }) })
    return () => { alive = false }
  }, [backend, mediaUrl, mediaKind])
  // Review B3: a generated voice (voiceFromJob, e.g. a qwen3-tts run picked
  // as the lipsync track) has no local blob URL, it is a prior job id, not
  // an upload. Skipping it left `seconds` undefined for exactly the run
  // useCloudCreate re-uploads at submit time (voiceFromJob && studioModel),
  // so the meter showed a 5-second price for a 60-second voice and booked
  // twelve times that (heygen-twin: shown 15,000, booked 180,000 at 60s,
  // measured in review-studio-B.md B3). Same async-only write rule as
  // `measured` above; the job fetch and the duration probe both go through
  // the callback, never the render body.
  const voiceJobId = backend === 'cloud' && intent === 'lipsync' && !audioInput && lengthRate?.basis !== 'video' ? voiceFromJob?.jobId : undefined
  const [measuredVoice, setMeasuredVoice] = useState<{ jobId: string; seconds: number | undefined } | null>(null)
  useEffect(() => {
    let alive = true
    if (!voiceJobId) return
    void getJob(voiceJobId)
      .then((job) => (job.result_url ? mediaSeconds(job.result_url, 'audio') : undefined))
      .then((v) => { if (alive) setMeasuredVoice({ jobId: voiceJobId, seconds: v }) })
      .catch(() => { if (alive) setMeasuredVoice({ jobId: voiceJobId, seconds: undefined }) })
    return () => { alive = false }
  }, [voiceJobId])
  const inputSeconds =
    (measured && measured.url === mediaUrl ? measured.seconds : undefined) ??
    (measuredVoice && measuredVoice.jobId === voiceJobId ? measuredVoice.seconds : undefined)
  // Fotos der Referenzleiste und Bilder pro Lauf gehen in den Preis ein: die
  // Fotos in den Preis EINES Bildes (der Anbieter rechnet sie je Bild), die
  // Anzahl als Faktor darueber.
  const references = useCreateStore((s) => s.references)
  const cloudImageCount = useCreateStore((s) => s.cloudImageCount)
  const extraPhotos = intent === 'edit' || intent === 'animate' ? references.length : 0
  const imageCount = backend === 'cloud' ? runImageCount(intent, cloudImageCount, characterUse) : 1
  // Swap: the chosen length counts, not the whole video, and every photo is
  // billed on its own (the same seconds as the slider and the server).
  // Scene to Video: the clip up to 10 seconds, and the options the run sets
  // itself from the clip (length, VACE size, Aleph's keyframe list), so the
  // shown price is the booked one. A first frame counts where the model bills
  // it as a reference.
  const sceneClipInfo = sceneTab && scene.clip && scene.clip.videoUrl === videoInput?.url ? scene.clip : null
  const sceneWithFrame = sceneTab && !!studioPick && sceneReadsFrame(studioPick) && !!sceneFrameFor(scene, videoInput?.url)
  const priceSeconds = swap && studioPick && inputSeconds !== undefined ? swapPricedSeconds(studioPick, swapSeconds, inputSeconds)
    : sceneTab && inputSeconds !== undefined ? sceneClipSeconds(inputSeconds)
    : inputSeconds
  const billedPhotos = swap && studioPick ? swapBilledPhotos(studioPick, swapFigures.length)
    : sceneWithFrame && studioPick && STUDIO_MODELS[studioPick]?.price.perReference ? 1 : 0
  const priceOptions = sceneTab && studioPick
    ? { ...cloudStudioOptions, ...sceneFixedOptions(studioPick, { seconds: inputSeconds, width: sceneClipInfo?.width, height: sceneClipInfo?.height }, sceneWithFrame) }
    : cloudStudioOptions
  const studioPrice = useStudioPrice(studioPick, priceOptions, prompt, runSeconds ?? priceSeconds, extraPhotos, billedPhotos)
  const setCloudStudioCredits = useCreateStore((s) => s.setCloudStudioCredits)
  // Der Preis der gemessenen Laenge, bei einer Stimme der Zeichen des Textes.
  // Er steht im selben Speicher wie ein Studio-Preis, geht als Deckel mit dem
  // Start mit (useCloudCreate), und nach einem 409 quote_changed steht dort
  // die Zahl des Servers, der selbst misst.
  const lengthShown = lengthRate
    ? lengthCredits(runModel, lengthRate.basis === 'chars' ? Array.from(prompt).length || undefined : inputSeconds)
    : null
  useEffect(() => {
    setCloudStudioCredits(studioPrice?.credits ?? lengthShown ?? null)
  }, [studioPrice?.credits, lengthShown, setCloudStudioCredits])
  // Dieselbe Zahl wie im Zaehler: nach einem 409 steht im Speicher der Preis
  // des Servers, und die Deckungspruefung muss ihn benutzen.
  const cloudStudioCredits = useCreateStore((s) => s.cloudStudioCredits)
  // New voice with lips (14.11.2026): the second step belongs to the price of
  // this start; button and cover check count it (lib/render/sound.ts).
  const sound = useCreateStore((s) => s.sound)
  const hubReleased = useCharacterHubReleased()
  const soundOn = soundApplies(intent, backend, hubReleased) ? sound : undefined
  const lipsyncOn = soundOn === 'lipsync'
  const lipsyncExtra = useCreateStore((s) => (lipsyncOn ? s.lipsyncCredits ?? 0 : 0))
  const lipsyncModel = useCreateStore((s) => s.lipsyncModel)
  const soundProblem = soundInputError(soundOn, swap ? swapFigures.length : 1, backend, !!audioInput || !!voiceFromJob, lipsyncModel)
  const costFallback = quota?.costs[quotaCostKind(runKind)] ?? 0
  // The exact rule the meter chip renders, so the button can never invite a run
  // the chip is already refusing. Credits alone were not enough: a user out of
  // monthly character trainings kept an enabled Create button and got a 429.
  // A Studio pick that could not get a server-confirmed price (old server,
  // unreachable) gates the button off too. Booking against a guessed number
  // risks a 409 the customer only sees after pressing Create.
  const creditsOk =
    backend !== 'cloud' ||
    (quota != null &&
      !(studioPick && studioPrice?.error) &&
      meterState(
        quota,
        imageCount * (studioPick
          ? (studioPrice?.credits ?? costFallback) + pictureStepCredits(intent, threeDWay, studioPick, prompt)
          : lengthRate
            ? (cloudStudioCredits ?? lengthShown ?? costFallback)
            : runCredits(intentKind, intentOp, runModel, runSeconds, costFallback, targetResolution)) + lipsyncExtra,
        runKind,
        intentOp,
      ).kind === 'ok')
  // The hosted endpoints only honour negative_prompt for a few families —
  // hide the toggle (and the collapsed field) where it would be silently
  // dropped, like the other dead knobs on cloud.
  // The same on the Mac's video lane: Wan and the dev pipelines of LTX read
  // one, a distilled LTX reads none and the second engine ends with an error
  // on the flag. The catalogue entry of the model the lane runs says which
  // (`negativePrompt` of `video_list_models`).
  // Extend runs on the same engines, from the clip's last frame.
  const macVideoLane = backend === 'local' && isMlxImageHost() && (intent === 'video' || intent === 'animate' || intent === 'extend')
  // The Mac's music engine takes a style and lyrics and no negative prompt.
  const macMusicLane = backend === 'local' && isMlxImageHost() && intent === 'music'
  const negSupported = backend === 'cloud'
    ? cloudModelById(runModel)?.negative_prompt === true
    : macMusicLane || soundTab ? false
    : !macVideoLane || mlxVideoLaneEntry(videoModels, videoModel, intent)?.mlxVideo?.negativePrompt === true
  // R5-66: see maskGate.ts for the full rule and why 'edit' differs from Web.
  const needsMask = needsMaskFor(intent, backend, !editNeedsMask(runModel))
  // Local Edit: a mask the picked model cannot read, and the empty prompt
  // that removes what was painted (lib/local-edit-mask).
  const localMask = useLocalEditMask()
  // Per-intent readiness for the 2.5.8 categories (mirrors the submit-time
  // checks of BOTH lanes so the button never invites a doomed run). The
  // local lanes always speak from a portrait (no hosted resync endpoints)
  // and extend continues from the picked clip's extracted last frame, which
  // lives in `source`.
  const lipsyncNeedsClip =
    backend === 'cloud' &&
    intent === 'lipsync' &&
    cloudModelById(modelForOp('video', 'lipsync', cloudOpModel))?.lipsync_source === 'video'
  // A Studio model names its own required inputs (studio-contract.ts's
  // schema). A presenter endpoint (HeyGen) reads only the voice and needs no
  // photo at all, unlike every classic lipsync model.
  const studioNeeds = studioPick ? intentRequiredInputs(intent, studioPick) : []
  // A character on the chip makes the start image itself (CharacterChip):
  // a video tab without an image of the user's own is ready all the same.
  const macTalkReady = useCreateStore((s) => mlxTalking(s.videoModelList).ready)
  const characterStart = characterMakesStart(backend, intent, selectedCharacter, !!source, macTalkReady)
  const hasStart = !!source || characterStart
  const specialReady =
    intent === 'character'
      ? (characterUse ? !!selectedCharacter : trainImages.length >= 4)
      : intent === 'lipsync'
        // A Mac runs it once the model's own download is on disk (the line
        // above the chips offers it).
        ? (!!audioInput || (backend === 'cloud' && !!voiceFromJob)) &&
          !(backend === 'local' && isMlxImageHost() && !macTalkReady) &&
          (lipsyncNeedsClip
            ? !!videoInput
            : studioPick
              ? (!studioNeeds.includes('source_path') || !!source)
              : hasStart)
        : intent === 'extend'
          ? (backend === 'cloud' ? !!extendSource : hasStart)
          : intent === 'motion'
            ? hasStart && !!videoInput
            : sceneTab
              // The same checks as the start (useCloudCreate / useCreate):
              // the button never invites a run that stops at once.
              ? !scene.frameBusy && (backend === 'cloud'
                ? !!studioPick && !sceneProblem({
                  model: studioPick, prompt, hasVideo: !!videoInput, seconds: sceneClipInfo?.seconds,
                  bytes: videoInput?.blob.size, name: videoInput?.name,
                })
                : !sceneLocalProblem({ hasVideo: !!videoInput, seconds: sceneClipInfo?.seconds, prompt }))
            : swap
              // Studio models only: without one in the server's catalogue the
              // tab says so (SwapControls) and the button stays off.
              ? !!studioPick && swapReady(studioPick, {
                hasVideo: !!videoInput, figures: swapFigures, consent: swapConsent,
                frameJobId: swapConfirmedFrame(swapBuilt, videoInput?.url, swapFigures),
              })
              : addSound
                ? soundAddReady && !!soundClip
                : true
  // A half-installed bundle is pickable long before it is usable: the lane
  // list refills as soon as the diffusion model lands, while the VAE it needs
  // is still coming down. Measured on the box 2026-08-15 at 88 percent of the
  // Wan 2.2 bundle. Submitting there buys a ComfyUI error about a file that is
  // already on its way, so the button waits for the run that is filling this
  // lane. Local only: a cloud render needs nothing from that download.
  const installing = useSyncExternalStore(
    subscribeInstallRuns,
    () => (backend === 'local' && meta.requiresModels ? getInstallRun(meta.requiresModels).running : false),
  )
  // On a Mac the Stage offers the setup while a lane has nothing to run on
  // (./stageGate, the same rule). Create stayed armed below that card, and a
  // press answered "Add checkpoints or FLUX models to ComfyUI." in red, on a
  // machine that has no ComfyUI (persona walk, 09.10.2026). The button waits
  // for the setup and says so. `mlxMissing` is null off the Mac, so nothing
  // changes there.
  const macSetupFirst = !!mlxMissing && stageShowsSetupCard({
    backend,
    requiresModels: meta.requiresModels,
    mlxMissing,
    connected: null,
    modelsLoaded,
    laneModelCount: laneModelCount(intent, meta.requiresModels, { image: imageModels, video: videoModels, audio: [], lipsync: [], motion: motionModels }),
  })
  // Local Enhance runs on a file in models/upscale_models. Without one the
  // Stage offers the download and the button waits for it.
  // A Mac runs Enhance with SeedVR2 (macUpscale) and shows the tab only
  // with it installed, so models/upscale_models does not count there.
  const upscaleReady = macUpscale || localUpscaleReady({ backend, intent, upscaleModelCount })
  // Video and Animate (David, 22.12.2026): a cloud pick of the other tab that
  // this one cannot run and that has no twin of its family here holds the
  // button, so no other, differently priced model runs in its place. On this
  // computer the run is free and the first pick is often the app's own: the
  // lane takes another model there, and the same line names it.
  const videoLaneOp = intent === 'animate' ? 'animate' as const : intent === 'video' ? 'generate' as const : null
  const offLaneModel = backend === 'cloud' && videoLaneOp && !characterUse ? videoPickOffLane(videoLaneOp, cloudVideoModel) : undefined
  const videoPickLine = hub || !videoLaneOp ? null
    : offLaneModel ? offLaneVideoLine(offLaneModel.label, intent)
    : backend === 'local' && !isMlxImageHost() ? laneVideoSwapLine(videoModels, videoModel, intent, (n) => localModelLabel(n).label)
    : null
  const canGenerate =
    !offLaneModel &&
    !macSetupFirst &&
    (!needPrompt || optionalPrompt || prompt.trim().length > 0 || localMask.removes) &&
    (!needsSource || hasStart) &&
    (!needsMask || !!mask) &&
    !localMask.block &&
    specialReady &&
    !soundProblem &&
    upscaleReady &&
    creditsOk &&
    !installing
  // The Sound tab says what it needs above the field (SoundTabControls); the
  // generic line would be Cutout's "remove the background" (test app 27.11.).
  const showNoPromptHint = intent !== 'sound' && shouldShowLaneHint({ needPrompt: needPrompt && !optionalPrompt, isGenerating, intent, specialReady })
  // A caption that names the missing inputs is a note above the prompt
  // window (laneHint.ts isInputHint); the action captions stay inside it.
  const inputNote = showNoPromptHint && !needsMask && isInputHint(intent)
  const laneCaption = noPromptHint(meta.id, backend, backend === 'local' && isMlxImageHost(), trainKind)
  // The disabled button says which input it waits for (laneHint.ts).
  const missingSource = sceneTab
    ? (!videoInput ? 'Add your scene video first.' : scene.frameBusy ? 'Your first frame is still being made.' : null)
    : missingSourceHint({ intent, needsSource, hasSource: hasStart })
  // The price of a cloud run of the Character tab, named on the button.
  // Local runs cost nothing and show none.
  const hubCredits = hub && backend === 'cloud'
    ? ((studioPick ? studioPrice?.credits : (cloudStudioCredits ?? lengthShown)) ?? null) !== null
      ? (studioPick ? studioPrice!.credits : (cloudStudioCredits ?? lengthShown)!) * imageCount + lipsyncExtra
      : null
    : null
  // Swap Character names its price on the button (the web's CreateButton):
  // a paid video run, priced by its length. With a new voice the lip sync
  // step is in the figure too. In the Character tab every cloud run names it.
  const createPrice = (swap || sceneTab) && backend === 'cloud' && priceSeconds !== undefined && studioPrice
    ? swapShortCredits(studioPrice.credits + lipsyncExtra)
    : lipsyncOn && lipsyncExtra > 0 && (studioPrice?.credits ?? cloudStudioCredits ?? lengthShown) != null
      ? swapShortCredits((studioPrice?.credits ?? cloudStudioCredits ?? lengthShown ?? 0) + lipsyncExtra)
      : hub && hubCredits != null ? swapShortCredits(hubCredits) : null
  // The Character tab: what the area above says about this window (hubRun).
  // The one click swap and the states of the stage in which nothing can be
  // made yet bring their own button; everything else is the run of the tab.
  const hubSwap = useHubRun((st) => st.swap)
  const hubStage = useHubRun((st) => st.stage)
  const hubRun = hub ? (hubSwap ?? hubStage?.run ?? null) : null
  const hubField = hubRun?.field ?? null
  // The training page and the unsaved new character (3.1.3) have no window.
  const hubStep = useCreateStore((s) => s.hubStep)
  const hubTraining = hub && intent === 'character' && characterTab === 'train'
  const hubAction = actionOfIntent(intent)
  // The field stands on every action. Where the action takes no text, it
  // says so and takes none.
  const hubNoText = hub && !needPrompt && !hubField
  const hubNote = !hub ? null
    : hubRun ? (!hubRun.ready && !hubRun.running ? hubRun.hint ?? null : null)
      : showNoPromptHint && !needsMask && isInputHint(intent) ? laneCaption : null
  // The video of Swap and Motion can come in through the window as well.
  const hubUpload = hub && (intent === 'motion' || (swap && hubReleased && backend === 'cloud'))
  const setHubWindow = useHubRun((st) => st.setWindow)
  const hubTakesNegative = needPrompt && !optionalPrompt && negSupported
  useEffect(() => { if (hub) setHubWindow(needPrompt && !hubField, hubTakesNegative) }, [hub, needPrompt, hubField, hubTakesNegative, setHubWindow])
  const setTrainStart = useHubRun((st) => st.setTrainStart)
  const trainDoes = useRef({ run: guardedGenerate, cancel: guardedCancel })
  useEffect(() => { trainDoes.current = { run: guardedGenerate, cancel: guardedCancel } })
  useEffect(() => {
    if (!hubTraining) return
    setTrainStart({ ready: canGenerate, running: isGenerating, price: createPrice ?? null, run: () => trainDoes.current.run(), cancel: () => trainDoes.current.cancel() })
  }, [hubTraining, canGenerate, isGenerating, createPrice, setTrainStart])
  useEffect(() => { if (!hubTraining) setTrainStart(null) }, [hubTraining, setTrainStart])
  const submit = () => {
    if (hubRun) { if (hubRun.ready && !hubRun.running) hubRun.run(); return }
    if (canGenerate && !isGenerating && !otherTabRun) guardedGenerate()
  }


  // The training page has its one button in the page (TrainStart); until a
  // new character is saved there is nothing to run. On both, no row and no
  // window under the page (David, 21.11.2026).
  if (hubTraining || (hub && hubStep === 'new')) return null

  // Edit Audio (#308) has its own field and buttons (AudioEditPanel). No
  // prompt window and no Generate under it: they would run nothing.
  if (soundEdit) {
    return (
      <div className="shrink-0 flex flex-col justify-end px-4 pb-4 pt-2 min-h-[192px]" data-prompt-window-area>
        <div className="mx-auto w-full max-w-[660px] space-y-2.5">
          <SpecialControls intent={intent} />
        </div>
      </div>
    )
  }

  return (
    // A stable min-height (bottom-anchored) so the prompt window occupies the
    // same vertical space on every tab — utility modes (no LaneControls / no
    // prompt) don't shrink it. That keeps the viewer + gallery row above it the
    // exact SAME height across all tabs, not just within one.
    <div className="shrink-0 flex flex-col justify-end px-4 pb-4 pt-2 min-h-[192px]" data-prompt-window-area>
      {/* 660, nicht 760: dieselbe Spalte wie im Chat, und dieselbe Rechnung.
          Die 760 waren hier als KOPIE von --lu-measure eingetippt; seit die
          App eine --ui-scale hat, wird die Zahl mitskaliert, 760 ergaebe also
          874 gerenderte px. 660 × 1.15 = 759 — die Breite, die diese Spalte
          vor der Umstellung hatte. Siehe --lu-measure in index.css; dass die
          Zahl hier doppelt steht statt den Token zu lesen, ist ein eigener
          Befund und hier nicht behoben. */}
      {/* The same in every tab, the Character tab included (David,
          16.11.2026): this width, this place, this frame. */}
      <div className="mx-auto w-full max-w-[660px] space-y-2.5">
        {special && !hub && <SpecialControls intent={intent} />}
        {intent === '3d' && <ThreeDControls {...threeDControlFacts(backend, studioPick)} studioId={studioPick} pictureFirst={backend === 'local' || isPictureFirstRun(threeDWay, studioPick)} />}
        {/* Swap Character's options are its own panel above (SpecialControls). */}
        {/* Scene to Video: the clip sets length and size, the look and the
            style stand in the settings (SceneSettings). */}
        {!isUtility && !swap && !hub && !sceneTab && <LaneControls />}
        {!hub && <CharacterNote />}
        {!hub && <CastPanel />}
        {/* The Character tab's row, where the other tabs have theirs. */}
        {hub && <HubActionRow />}
        {hubNote && (
          <p className="t-body text-gray-500 text-center px-3.5" data-testid="lane-input-note">{hubNote}</p>
        )}
        {inputNote && !hub && (
          <p className="t-body text-gray-500 text-center px-3.5" data-testid="lane-input-note">{laneCaption}</p>
        )}
        {videoPickLine && !inputNote && (
          <p className="t-body text-gray-500 text-center px-3.5" data-testid="lane-input-note">{videoPickLine}</p>
        )}

        <div className="rounded-[var(--radius-panel)] bg-white/[0.03] border border-white/[0.06] focus-within:border-white/15 transition-colors" data-prompt-window>
          {(needPrompt || hub) && (
            // The prompt assistant (B43) sits in the field's corner, not in the
            // action bar: there every pixel is the model chip's, whose whole
            // name has to fit at 760 px (FEHLER-Q4 #2). The field keeps its
            // width and only leaves room for the button inside (pr-7).
            <div className="relative px-3.5 pt-3">
              {!hub && (
                <div className="absolute top-2 right-2">
                  <PromptAssistant onUse={setPrompt} align="right" />
                </div>
              )}
              <PromptField
                className={hub ? undefined : 'pr-7'}
                value={hubField ? hubField.value : hubNoText ? '' : prompt}
                onChange={hubField ? hubField.onChange : setPrompt}
                disabled={hubNoText}
                placeholder={
                  hubField ? hubField.placeholder
                  : hubNoText ? `${hubAction && !(intent === 'character' && characterTab === 'train') ? ACTION_LABEL[hubAction] : 'Training'} needs no text.`
                  : hub && (characterUse || intent === 'edit') && hubStage?.placeholder ? hubStage.placeholder
                  : characterUse
                    ? 'Describe the scene for your character…'
                    // R5-66: the shared 'edit' placeholder promises a maskless
                    // restyle that only the local lane actually allows once a
                    // cloud model requires a mask.
                    : (intent === 'edit' && needsMask
                      ? 'Describe the new look. Paint an area first to tell it what to change…'
                      : localMask.masked && !localMask.block
                        ? MASK_PROMPT_PLACEHOLDER
                      // The Mac edits from the prompt, and under a mask
                      // where one is painted. Without one it does not
                      // restyle at a denoise as the Windows graph does, so
                      // the shared sentence would promise the wrong thing.
                      : intent === 'edit' && backend === 'local' && isMlxImageHost()
                        ? MAC_EDIT_PLACEHOLDER
                      // Cloud music: the field asks for what the model does
                      // with it, a description or the lyrics it sings.
                      : intent === 'music' && backend === 'cloud'
                        ? MUSIC_PLACEHOLDER[musicText(runModel).main]
                        : addSound
                          ? 'Optional: what should be heard. Rain on the window, footsteps on gravel…'
                          : meta.placeholder)
                }
                onSubmit={submit}
              />
            </div>
          )}

          {/* Das Negativfeld sieht aus wie ein Feld.
              Bis 2.6.7 war es eine randlose Zeile unter einer 1px-Trennlinie,
              in derselben Schriftgroesse (13px) und auf derselben Kante
              (x=282,2 gemessen) wie der Prompt darueber — nichts an ihm sagte
              „hier faengt eine zweite Eingabe an". Der Wert stand zudem in
              `text-gray-400`, waehrend die globale Platzhalterregel gray-200
              malte: 6,78:1 fuer das Getippte gegen 13,91:1 fuer den
              Platzhalter (WCAG 2.1 auf #1b1b1b, gemessen 01.09.2026). Das Feld
              war leer auffaelliger als gefuellt.
              Jetzt: eigene Flaeche + eigener Rand (dasselbe Rezept wie das
              Panel drumherum, eine Stufe schwaecher), und der eingetippte
              Negativprompt ist ein Wert wie jeder andere — er erbt die
              Textfarbe des Promptfeldes statt gedimmt zu werden. Wie stark
              der Platzhalter dagegen zuruecktritt, entscheidet jetzt
              ausschliesslich die ::placeholder-Regel in index.css. */}
          <AnimatePresence>
            {showNegative && needPrompt && !optionalPrompt && negSupported && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                className="overflow-hidden"
              >
                <div
                  id="negative-prompt-field"
                  className="mx-3.5 mt-2.5 px-2.5 py-2 rounded-[var(--radius-control)] bg-white/[0.03] border border-white/[0.08] focus-within:border-white/20 transition-colors"
                >
                  <span className="t-label text-gray-500 block pb-1">Negative prompt</span>
                  <PromptField
                    value={negativePrompt}
                    onChange={setNegativePrompt}
                    placeholder="What to avoid…"
                    maxHeight={NEGATIVE_FIELD_MAX}
                  />
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Ein Lauf, der weder Prompt noch Maske hat, bekommt die
              gattungstypische Kurzanleitung (noPromptHint). Braucht die
              Absicht eine gemalte Maske (Eraser, Cloud-Edit ohne
              maskenloses Modell), steht stattdessen die eine Zeile, die den
              Zustand der Maske selbst beschreibt, sonst stuende dort ein
              Text, der beim Radiergummi nie zutrifft ("remove the
              background"). */}
          {showNoPromptHint && !needsMask && !inputNote && !hub && (
            <div className="px-3.5 py-3 t-body text-gray-500">
              {laneCaption}
            </div>
          )}
          {localMask.block && !isGenerating && (
            <div role="status" className="px-3.5 py-3 t-body text-gray-300">{localMask.block}</div>
          )}
          {needsMask && !needPrompt && !isGenerating && (
            <div className="px-3.5 py-3 t-body text-gray-500">
              {mask ? 'Mask ready. Hit Create.' : 'Paint over what should go, then hit Create.'}
            </div>
          )}

          {/* Action bar */}
          <div className="flex items-center gap-1.5 px-2.5 py-2 border-t border-white/[0.05]">
            {hubUpload && <HubVideoUpload disabled={isGenerating || !!hubRun?.running} />}
            {sceneTab && <SceneVideoButton />}
            {/* Ein Schalter, der sagt, dass er einer ist. „Neg" war eine
                Abkuerzung, deren Aufloesung nur im Hover-`title` stand, und
                der Knopf meldete seinen Zustand an nichts ausser der
                Hintergrundfarbe: kein `aria-pressed`, kein `aria-expanded`,
                also fuer einen Screenreader ein gewoehnlicher Knopf ohne
                Zustand. Beides steht jetzt da, und `aria-controls` zeigt auf
                das Feld, das er aufklappt. */}
            {needPrompt && !optionalPrompt && negSupported && !hub && (
              <button
                onClick={toggleNegative}
                aria-pressed={showNegative}
                aria-expanded={showNegative}
                aria-controls="negative-prompt-field"
                className={cn('t-control px-2 h-[var(--control-h-sm)] rounded-md transition-colors', showNegative ? 'bg-white/10 text-gray-200' : 'text-gray-500 hover:text-gray-300 hover:bg-white/[0.05]')}
                title="Say what the render should avoid"
              >
                Negative
              </button>
            )}
            {needPrompt && !hub && <PromptHistory onPick={setPrompt} />}
            <div className="flex-1" />
            {/* The backend axis moved to the global header switch (2.5.7) —
                the Composer just reflects it via the CreditsMeter. */}
            {backend === 'cloud' && !hub && <CreditsMeter />}
            {/* Portplan Abschnitt 5, Punkt 3: der Server ist die einzige
                Preiswahrheit fuer ein Studio-Modell. Ist er nicht erreichbar
                oder zu alt (studio.ts, OLDER_SERVER_MESSAGE), bleibt Create
                gesperrt UND sagt hier woran es liegt, statt still auf die
                Formel-Vorschau zurueckzufallen und dann doch zu buchen. */}
            {studioPick && studioPrice?.error && (
              <span className="t-control text-red-300">{studioPrice.error}</span>
            )}
            {meta.id === 'upscale' && backend === 'local' && !macUpscale && <UpscaleSizeControls />}
            {meta.id === 'upscale' && macUpscale && (
              <Tooltip content="How much larger the picture gets. Up to 4096 pixels on the longest side.">
                <div>
                  <Segmented
                    size="sm"
                    layoutId="mac-upscale-scale"
                    ariaLabel="Enhance factor"
                    value={String(macUpscaleScale)}
                    onChange={(v) => setMacUpscaleScale(Number(v) as MacUpscaleFactor)}
                    options={MAC_UPSCALE_FACTORS.map((f) => ({ value: String(f), label: `${f}x` }))}
                  />
                </div>
              </Tooltip>
            )}
            {meta.id === 'upscale' && backend === 'cloud' && (
              <Tooltip content="Target resolution for the upscale pass.">
                <div>
                  <Segmented
                    size="sm"
                    layoutId="upscale-res"
                    value={targetResolution}
                    onChange={(v) => setTargetResolution(v as '2k' | '4k' | '8k')}
                    options={[{ value: '2k', label: '2K' }, { value: '4k', label: '4K' }, { value: '8k', label: '8K' }]}
                  />
                </div>
              </Tooltip>
            )}
            {/* Custom ComfyUI graphs only run on the local backend, so the
                manager only shows where it can do something. Until the button
                was clicked once, a small dot marks it as new (the owner
                2026-08-02: no banner line, just a minimal marker that goes
                away on click). */}
            {/* On the video tabs and Motion Control the button carries words.
                Discord, 15.10.2026: a reporter had a Wan 2.2 Animate workflow
                running in ComfyUI and did not know LU could run it; the bare
                icon never told him. */}
            {backend === 'local' && !isMlxImageHost() && !hub && (
              <Tooltip content="Your own ComfyUI workflows, and the tags that pair them with models.">
                <div className="relative">
                  {OWN_WORKFLOW_INTENTS.has(meta.id) ? (
                    <Button variant="ghost" size="sm" icon={Workflow} onClick={onOpenWorkflows} title="Workflows and tags" ariaLabel="Use your own ComfyUI workflow">Use your own ComfyUI workflow</Button>
                  ) : (
                    <Button variant="ghost" size="sm" icon={Workflow} iconOnly onClick={onOpenWorkflows} title="Workflows and tags" />
                  )}
                  {shouldShowManagerNotice(backend, managerNoticeSeen) && (
                    <span
                      aria-hidden
                      className="absolute top-0 right-0 w-1.5 h-1.5 rounded-full bg-lu-accent pointer-events-none"
                    />
                  )}
                </div>
              </Tooltip>
            )}
            {hub && (
              // The one settings icon of the window: the model, the size and
              // everything else of the tab (AdvancedDrawer).
              <Tooltip content="Model, size and all other settings.">
                <Button variant="ghost" size="sm" icon={SlidersHorizontal} iconOnly onClick={onOpenAdvanced} title="Advanced settings" />
              </Tooltip>
            )}
            {!isUtility && !hub && !soundTab && (
              <>
                <CharacterChip />
                <ModelChip />
                <ImageCountChip />
                <Tooltip content="All advanced settings. Sampler, seed, LoRA, VAE and more.">
                  <Button variant="ghost" size="sm" icon={SlidersHorizontal} iconOnly onClick={onOpenAdvanced} title="Advanced settings" />
                </Tooltip>
              </>
            )}
            {hubRun?.running ? (
              <Button variant="danger" size="md" icon={X} onClick={hubRun.cancel} disabled={hubRun.cancelDisabled}>Cancel</Button>
            ) : isGenerating ? (
              <Button variant="danger" size="md" icon={X} onClick={guardedCancel}>Cancel</Button>
            ) : otherTabRun ? (
              <span className="inline-flex" title={foreignRunLine(otherTabRun)} data-testid="create-waits-for-other-tab">
                <Button variant="primary" size="lg" icon={Sparkles} disabled>Create</Button>
              </span>
            ) : hubRun ? (
              <span className="inline-flex" title={hubRun.ready ? undefined : hubRun.hint}>
                <Button variant="primary" size="lg" icon={Sparkles} disabled={!hubRun.ready} onClick={hubRun.run}>
                  {hubRun.price ? `${hubRun.label} · ${hubRun.price}` : hubRun.label}
                </Button>
              </span>
            ) : (
              // The span carries the hint: a disabled button takes no pointer,
              // so a title on the button itself would never show.
              <span className="inline-flex" title={macSetupFirst ? MAC_SETUP_FIRST : (localMask.block ?? missingSource ?? (offLaneModel ? videoPickLine ?? undefined : undefined) ?? (upscaleReady ? undefined : UPSCALE_MODEL_FIRST))}>
                <Button variant="primary" size="lg" icon={Sparkles} disabled={!canGenerate} onClick={guardedGenerate}>
                  {/* Swap Character names its price on the button (the web's
                      CreateButton): a paid video run, priced by its length. */}
                  {/* With a new voice the lip sync step is in the figure too. */}
                  {createPrice ? `Create · ${createPrice}` : 'Create'}
                </Button>
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** The upload of the window (Character tab): the video of Swap and Motion,
 *  the same file the line in the area above takes. */
function HubVideoUpload({ disabled }: { disabled: boolean }) {
  const setVideoInput = useCreateStore((s) => s.setVideoInput)
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="video/mp4,video/webm,video/quicktime"
        className="hidden"
        aria-label="Upload the video"
        data-hub-upload
        onChange={(e) => { const f = e.target.files?.[0]; if (f) setVideoInput(mediaRefFrom(f)); e.target.value = '' }}
      />
      <Tooltip content="Add the video.">
        <Button variant="ghost" size="sm" icon={Upload} iconOnly disabled={disabled} onClick={() => input.current?.click()} title="Upload the video" />
      </Tooltip>
    </>
  )
}

/**
 * Die Reglerzeile steht MITTIG ueber der Promptbox.
 *
 * 05.09.2026, am Windows-Bau: „die einstellungen ueber der promptbox
 * sollen immer mittig ueber der promptbox zentriert stehen." Das dreht D-S32
 * aus 2.6.8 zurueck, und zwar bewusst: dort war die Zeile auf die linke Kante
 * des Prompttextes gesetzt worden (`justify-start` plus 15px Polster), weil
 * eine mittige Zeile ueber linksbuendigem Text als zweite Kante gelesen
 * wurde. Der Inhaber sieht es umgekehrt, und ihm gehoert die Entscheidung.
 *
 * Gemessen am laufenden Bau (1296x808, --ui-scale 1.15, gerenderte Pixel):
 * die Promptbox steht auf Mitte x=648, der Inhalt der Reglerzeile auf x=505,7
 * (Image) und x=497,4 (Edit), also 142 bis 151 px links daneben.
 * `justify-center`
 * legt beide Mitten zusammen; der Kasten der Zeile ist ohnehin schon ein
 * Geschwister des Promptpanels und damit exakt gleich breit.
 *
 * Die Spezialflaechen der Unterkategorien (SpecialControls) stehen bereits
 * mittig, das ist hier also die einzige verbliebene Ausnahme.
 */
const LANE_ROW = 'flex items-center flex-wrap justify-center'

// Quality (proxy over steps) + Aspect (image) + Edit strength (edit).
// The tuning row above the prompt. It renders exactly the knobs the lane's
// submit path actually consumes, so nothing on screen is a dead control:
//   • image (generate / edit / character-use): quality + aspect (+ edit str)
//   • video LOCAL (any lane): steps + size + frames (frames follow the voice
//     on lipsync, so it's hidden there — useCreate derives it from the audio)
//   • video CLOUD regular (video / animate): same, cloud honours w/h/steps/frames
//   • video CLOUD specialized (lipsync / extend / motion): hidden — those ops
//     submit "bare" (fixed server-side), so the sliders would do nothing
//   • audio LOCAL (music): steps (Length lives in MusicControls)
//   • audio CLOUD (music): hidden — bare submit carries only duration + lyrics
export function LaneControls() {
  const intent = useCreateStore((s) => s.intent())
  const meta = INTENT_MAP[intent]
  const backend = useCreateStore((s) => s.backend)
  const characterTab = useCreateStore((s) => s.characterTab)
  const steps = useCreateStore((s) => s.steps)
  const setSteps = useCreateStore((s) => s.setSteps)
  const denoise = useCreateStore((s) => s.denoise)
  const setDenoise = useCreateStore((s) => s.setDenoise)
  const editStrength = useCreateStore((s) => s.editStrength)
  const setEditStrength = useCreateStore((s) => s.setEditStrength)
  const imageModelType = useCreateStore((s) => s.imageModelType)
  const imageModel = useCreateStore((s) => s.imageModel)
  const setImageQuality = useCreateStore((s) => s.setImageQuality)
  const width = useCreateStore((s) => s.width)
  const height = useCreateStore((s) => s.height)
  const setSize = useCreateStore((s) => s.setSize)
  const frames = useCreateStore((s) => s.frames)
  const setFrames = useCreateStore((s) => s.setFrames)
  const fps = useCreateStore((s) => s.fps)
  // W46: with scenes every scene has its own length in the settings, and the
  // length here would set nothing.
  const sceneCount = useCreateStore((s) => s.videoScenes.length)
  const scenesSet = sceneCount > 0 && backend === 'local' && (intent === 'video' || intent === 'animate')
  const scenesLine = <span className="t-label text-gray-600" data-testid="scenes-length-line">{sceneCount + 1} scenes, each with its length in Advanced settings</span>
  // The local Frames slider only ever reads fps (for the "Nf · Xs" caption);
  // it is set from the video model's own defaults (setVideoModel), never by
  // hand here, so there is no local setFps caller any more now that the
  // cloud Length control owns its own field (Review A kleiner Punkt 1).
  // Review A kleiner Punkt 1: the cloud Length control below reads and
  // writes ITS OWN frames/fps, not the local track's. See the field's doc
  // comment in createStore.ts.
  const cloudFrames = useCreateStore((s) => s.cloudFrames)
  const setCloudFrames = useCreateStore((s) => s.setCloudFrames)
  const cloudFps = useCreateStore((s) => s.cloudFps)
  const setCloudFps = useCreateStore((s) => s.setCloudFps)
  const videoModel = useCreateStore((s) => s.videoModel)
  const cloudVideoModel = useCreateStore((s) => s.cloudVideoModel)
  const cloudImageModel = useCreateStore((s) => s.cloudImageModel)

  // On the Mac: a pack that runs at its own steps has no use for the Quality
  // buttons, and the local Edit is an edit from the prompt alone, sampled
  // from pure noise like the Qwen-Image 2.1 edit on Windows, where the
  // strength slider does not reach the model either.
  const imageModelList = useCreateStore((s) => s.imageModelList)
  const mlxLocal = backend === 'local' && isMlxImageHost()
  // The long LTX clip goes by the Mac's memory (api/mlx-video
  // mlxVideoMaxFrames); Motion Control has not run so long.
  const macMemoryGb = useMacMemoryGb(mlxLocal)
  const macLengthGb = intent === 'motion' ? null : macMemoryGb
  const ownSampling = mlxLocal && runsAtOwnSampling(imageModelList, laneImageModel(imageModelList, imageModel, intent))
  // A Qwen edit through ComfyUI reads its own Edit strength, 1 = the
  // template's edit, as on the Mac (lib/edit-references, B46).
  const listedImageType = imageModelList.find((m) => m.name === imageModel)?.type
  const qwenStrength = backend === 'local' && !mlxLocal && readsEditStrength(listedImageType ?? classifyModel(imageModel), imageModel)
  const videoModelList = useCreateStore((s) => s.videoModelList)
  // Motion Control on the Mac runs the model of its own list.
  const motionModelList = useCreateStore((s) => s.motionModelList)
  const localOpModel = useCreateStore((s) => s.localOpModel)
  // Motion Control with a workflow of the user's own runs that workflow's
  // steps, size and length: the sliders below would set nothing.
  const motionWorkflow = useMotionOwnWorkflow()

  const base = MODEL_TYPE_DEFAULTS[imageModelType]?.steps ?? 25
  // The button shown as picked is the one whose step count is nearest to the
  // current one, measured on the ladder of the picked model.
  const activeQ = nearestKey(imageQualityLadder({ backend, imageModel, imageModelType }).steps, steps)

  // Character-Studio forks: the Train surface owns its own step control
  // (trainSteps in SpecialControls); Use is a plain image generate with the
  // trained LoRA attached, so it takes the image knobs below.
  const characterTrain = intent === 'character' && characterTab === 'train'
  const characterUse = intent === 'character' && characterTab === 'use'

  // The 2.5.8 specialized ops that submit "bare" on cloud (fixed server-side)
  // but consume the sliders locally — mirrors useCloudCreate's specialOp set.
  const specialOp = intent === 'lipsync' || intent === 'music' || intent === 'extend' || intent === 'motion'
  const kind: 'image' | 'video' | 'audio' =
    characterUse ? 'image' : intent === 'music' ? 'audio' : meta.isVideo ? 'video' : 'image'

  // dd29f359 (Portplan Abschnitt 6): the hosted video endpoints book whatever
  // lengths the provider actually prices (video-durations.json / the live
  // catalog's clip.durations), not a fixed 5s/8s pair. Cloud text-to-video /
  // animate is the only lane this reaches. Local video keeps its free
  // Frames slider (nothing here runs on the local track), and the 2.5.8
  // specialized ops (lipsync/music/extend/motion) submit bare and never see
  // this hook either (`knobsLive` below hides the whole row for them on
  // cloud). All hook calls stay UNCONDITIONAL (top of the component, before
  // any early return) so this never violates the rules of hooks across a
  // lane switch.
  const cloudVideoOp = intentToJob(intent).op
  const cloudVideoLaneModel = modelForOp('video', cloudVideoOp, cloudVideoModel || defaultCloudModel('video')?.id || '')
  const cloudVideoDurations = effectiveVideoDurations(cloudVideoLaneModel)
  // Review A kleiner Punkt 1 (studio-r2, 20.09.2026): this used to snap the
  // SHARED frames/fps and write back into them on every cloud model switch,
  // which silently rewrote the local Frames slider's remembered value too
  // (frames/fps back local video generation as well). Reading/writing
  // cloudFrames/cloudFps instead means a cloud length pick, or the snap this
  // effect performs when a model switch makes the current pick invalid,
  // never touches the local track's own frames/fps.
  const cloudVideoSeconds = cloudVideoDurations.length ? snapToVideoDuration(cloudVideoDurations, cloudFrames, cloudFps) : undefined
  useEffect(() => {
    if (
      backend === 'cloud' && kind === 'video' && !specialOp &&
      cloudVideoSeconds !== undefined && cloudFrames / cloudFps !== cloudVideoSeconds
    ) {
      setCloudFrames(cloudVideoSeconds * 16)
      setCloudFps(16)
    }
  }, [backend, kind, specialOp, cloudVideoSeconds, cloudFrames, cloudFps, setCloudFrames, setCloudFps])

  // Ein Studio-Modell bringt Format, Laenge und Qualitaet in seinem eigenen
  // Schema mit (die Schublade mit den Einstellungen). Die Regler hier schickten
  // Werte, die sein Endpunkt nicht liest, also stehen sie dort nicht.
  const laneKind = meta.isVideo ? 'video' : 'image'
  const lanePicked = (laneKind === 'video' ? cloudVideoModel : cloudImageModel) || defaultCloudModel(laneKind)?.id || ''
  if (backend === 'cloud' && !characterUse && !specialOp && isStudioModel(modelForOp(laneKind, cloudVideoOp, lanePicked))) return null

  if (characterTrain) return null
  // 3D has its own row (ThreeDControls): no size, steps or aspect. Sound has
  // no picture at all.
  if (intent === '3d' || intent === 'sound') return null

  // ── Image lanes: quality + aspect (+ edit strength) ──
  if (kind === 'image') {
    return (
      <div className={cn(LANE_ROW, 'gap-3')}>
        {/* Bis 2.6.7 stand hier `transform: scale(0.7)` — die vierte
            Skalierungsschicht der App. Sie schrumpfte nur das Bild: die Zeile
            belegte weiter ihre volle Layoutbreite, und die 1px-Kanten der
            Segmented-Pillen wurden auf 0,7px gemalt. Die 0,7 stehen jetzt in
            den Tokens, die Segmented und LabeledControl ohnehin lesen — als
            Zielgroessen, nicht als Faktor: 26px Control -> 18px, 12px
            Controltext -> 8px, 10px Label -> 7px, 8px Radius -> 6px. */}
        <div className="flex items-center gap-1.5 [--control-h-sm:18px] [--text-control:8px] [--text-label:7px] [--radius-control:6px]">
          {!ownSampling && (
          <LabeledControl label="Quality">
            <Segmented
              size="sm"
              layoutId="quality"
              value={activeQ}
              onChange={(k) => setImageQuality(k as ImageQuality)}
              options={[{ value: 'Draft', label: 'Draft' }, { value: 'Standard', label: 'Standard' }, { value: 'High', label: 'High' }]}
            />
          </LabeledControl>
          )}

          {/* Aspect only where the output size is actually user-chosen — a pure
              from-scratch image. Edit/mask ops force the output to the source
              image's dimensions (useCloudCreate overrides w/h from the source),
              so the control was dead there. */}
          {!meta.needsSource && (
            <LabeledControl label="Aspect">
              <Segmented
                size="sm"
                layoutId="aspect"
                value={aspectKey(width, height)}
                // B49 (3.0.9, Discord): the same rule as the ratio buttons in
                // Advanced settings (lib/create-resolution applyAspect), so
                // 16:9 here and 16:9 there give the same size.
                onChange={(k) => { const [rw, rh] = k.split(':').map(Number); const p = applyAspect(width, height, rw, rh); setSize(p.width, p.height) }}
                options={[
                  { value: '1:1', label: '1:1', icon: Square },
                  { value: '3:4', label: '3:4' },
                  { value: '4:3', label: '4:3' },
                  { value: '16:9', label: '16:9' },
                ]}
              />
            </LabeledControl>
          )}
        </div>

        {meta.id === 'edit' && !mlxLocal && !qwenStrength && (
          <div className="w-44">
            <Slider label="Edit strength" min={0.05} max={EDIT_MAX_DENOISE} step={0.05} value={Math.min(denoise, EDIT_MAX_DENOISE)} onChange={setDenoise} format={(v) => v.toFixed(2)} hint={EDIT_DENOISE_HINT} />
          </div>
        )}
        {meta.id === 'edit' && qwenStrength && (
          <div className="w-44">
            <Slider label="Edit strength" min={0.05} max={1} step={0.05} value={editStrength} onChange={setEditStrength} format={(v) => v.toFixed(2)} hint={EDIT_STRENGTH_HINT} />
          </div>
        )}
      </div>
    )
  }

  // Below here it's video/audio. The sliders only drive a render where the
  // submit path reads them — hide the whole row on the cloud specialized ops.
  const knobsLive = backend !== 'cloud' || !specialOp
  if (!knobsLive) return null

  // ── Audio (music) LOCAL: steps only — Length lives in MusicControls. ──
  //    Not on a Mac: its music engine runs the turbo model at its own eight
  //    steps (commands/music.rs), so a steps slider there set nothing. ──
  if (kind === 'audio') {
    if (mlxLocal) return null
    return (
      <div className={LANE_ROW}>
        <div className="w-56">
          <Slider label="Quality (steps)" min={1} max={Math.max(60, base)} step={1} value={steps} onChange={setSteps} format={(v) => `${v}`} />
        </div>
      </div>
    )
  }

  // ── Video on the Mac: the length, and nothing else. `video_generate` takes
  //    a prompt, a seed, a start image and a length; steps, guidance and size
  //    are the model's own (its catalogue entry and its engine), so a slider
  //    for them set nothing, and showed Wan's 25 steps under a distilled LTX
  //    (persona walk, 09.10.2026, Fund 19). The length counts on the grid
  //    and at the rate of the model the lane runs. With no model installed
  //    there is no row: its values would belong to no model (Fund 20). ──
  //    Extend is the same run from the clip's last frame, so it has the
  //    same row and not the sliders of the ComfyUI graph.
  // Talking Character on the Mac: no knob at all. Its length is the voice's,
  // its shape the portrait's, and the engine's a2v runs its own steps.
  if (mlxLocal && intent === 'lipsync') {
    return (
      <div className={LANE_ROW} data-testid="mac-talking-length">
        <span className="t-label text-gray-600">clip length follows your voice, up to 10 seconds</span>
      </div>
    )
  }
  if (mlxLocal && (intent === 'video' || intent === 'animate' || intent === 'extend' || intent === 'motion')) {
    const clip = intent === 'motion'
      ? motionModelList.find((m) => m.name === resolveLocalOpPick(localOpModel, motionModelList))?.mlxVideo
      : mlxVideoLaneEntry(videoModelList, videoModel, intent)?.mlxVideo
    if (!clip) return null
    return (
      <div className={LANE_ROW} data-testid="mac-video-length">
        {scenesSet ? scenesLine : <div className="w-56">
          <Slider
            label="Length"
            min={MLX_VIDEO_MIN_FRAMES}
            max={mlxVideoMaxFrames(clip.frameStep, macLengthGb)}
            step={clip.frameStep}
            value={mlxFramesOnGrid(frames, clip.frameStep, macLengthGb)}
            onChange={setFrames}
            format={(v) => `${v} frames · ${(v / clip.fps).toFixed(1)}s`}
          />
        </div>}
      </div>
    )
  }

  if (motionWorkflow) {
    return (
      <div className={LANE_ROW} data-testid="motion-own-workflow">
        <span className="t-label text-gray-600">{MOTION_OWN_WORKFLOW_NOTE}</span>
      </div>
    )
  }

  // ── Video: steps + size + frames. Anchor the Size tiers + step ceiling to
  //    the lane's ACTUAL video-model type — imageModelType doesn't track the
  //    video model (setVideoModel/setIntent set width/height but leave it), so
  //    keying off it would show image-centric sizes (1024p) on a 480p video
  //    graph. Mirror the store's per-intent typing (setIntent). ──
  const laneType = intent === 'lipsync' ? 'wans2v' : intent === 'motion' ? 'wananimate' : classifyModel(videoModel)
  const vdef = MODEL_TYPE_DEFAULTS[laneType] ?? MODEL_TYPE_DEFAULTS.unknown
  const nativeShort = Math.min(vdef.width, vdef.height) || 480
  const nativeLong = Math.max(vdef.width, vdef.height) || 832
  const scale = Math.min(width, height) / nativeShort
  const resTiers = [0.66, 1, 1.5]
  const activeRes = String(resTiers.reduce((b, m) => Math.abs(m - scale) < Math.abs(b - scale) ? m : b, 1))
  const applyRes = (mult: number) => {
    const landscape = vdef.width >= vdef.height
    const short = snap16(nativeShort * mult)
    const long = snap16(nativeLong * mult)
    setSize(landscape ? long : short, landscape ? short : long)
  }
  const stepMax = Math.max(40, Math.round((vdef.steps ?? 25) * 1.5))
  const showFrames = intent !== 'lipsync' // lipsync frames follow the voice length
  // The family's own range, as in the advanced settings (lib/video-length.ts).
  // This row had 9 to 121 for every model, so 362 frames of MiniMax H3 set in
  // the advanced settings drew the bar three times the width of the slider
  // (Discord, 20.10.).
  const frameRange = frameRangeFor(laneType)

  return (
    <div className={cn(LANE_ROW, 'gap-4')}>
      <div className="w-40">
        <Slider label="Quality (steps)" min={1} max={stepMax} step={1} value={steps} onChange={setSteps} format={(v) => `${v}`} />
      </div>
      <LabeledControl label="Size">
        <Segmented
          size="sm"
          layoutId="lane-res"
          value={activeRes}
          onChange={(k) => applyRes(Number(k))}
          options={resTiers.map((m) => ({ value: String(m), label: `${snap16(nativeShort * m)}p` }))}
        />
      </LabeledControl>
      {backend === 'cloud' && cloudVideoDurations.length > 0 ? (
        // The hosted endpoint renders exactly these lengths (Portplan
        // Abschnitt 6), no fixed 5s/8s pair, and no unpriced button: every
        // option here has a catalog price, live via credits.by_duration or
        // the base/long split runCredits already falls back to.
        <LabeledControl label="Length">
          <Segmented
            size="sm"
            layoutId="clip-length"
            value={String(cloudVideoSeconds ?? cloudVideoDurations[0])}
            onChange={(k) => { setCloudFrames(Number(k) * 16); setCloudFps(16) }}
            options={cloudVideoDurations.map((secs) => ({ value: String(secs), label: `${secs}s` }))}
          />
        </LabeledControl>
      ) : backend === 'cloud' && kind === 'video' && !specialOp ? (
        // Review A kleiner Punkt 2 (Runde 2 report): an empty durations list
        // (no live catalog entry AND no video-durations.json fallback) used
        // to fall through to the LOCAL Frames slider here, which writes
        // `frames`, while the cloud booking (bookedVideoSeconds) reads
        // `cloudFrames` and throws on an empty allowed list regardless of
        // what that field holds. Unreachable with today's data (every
        // generating video model in the catalog carries a durations list),
        // but showing a working-looking slider for a cloud pick that can
        // only ever fail books nothing, so a plain notice is honest instead.
        <span className="t-label text-gray-600">clip length is not available for this model yet</span>
      ) : scenesSet ? scenesLine : showFrames ? (
        <div className="w-44">
          <Slider label="Frames" min={frameRange.min} max={frameRange.max} step={frameRange.step} value={framesOnRange(frames, frameRange)} onChange={setFrames} format={(v) => `${v}f · ${(v / (fps || 16)).toFixed(1)}s`} />
        </div>
      ) : (
        <span className="t-label text-gray-600">clip length follows your voice</span>
      )}
    </div>
  )
}

function LabeledControl({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    // gap-1 statt gap-1.5: 0,375rem × 0,7 ≈ 0,26rem, gerundet auf die
    // 4px-Stufe des 16px-Rasters. Siehe die Reglerzeile oben.
    <div className="flex items-center gap-1">
      <span className="t-label text-gray-600">{label}</span>
      {children}
    </div>
  )
}

// ── aspect helpers ──
type AspectKey = '1:1' | '3:4' | '4:3' | '16:9'
const RATIO: Record<AspectKey, number> = { '1:1': 1, '3:4': 3 / 4, '4:3': 4 / 3, '16:9': 16 / 9 }

// Video dims want a multiple of 16 (the VAE/latent grid of the WAN/S2V/VACE
// families) — snap the resolution tiers to it so the graph never rejects them.
function snap16(n: number): number { return Math.max(128, Math.round(n / 16) * 16) }

function aspectKey(w: number, h: number): AspectKey {
  const r = w / h
  let best: AspectKey = '1:1'; let bestD = Infinity
  for (const k of Object.keys(RATIO) as AspectKey[]) {
    const d = Math.abs(RATIO[k] - r)
    if (d < bestD) { bestD = d; best = k }
  }
  return best
}

function nearestKey(map: Record<string, number>, val: number): string {
  let best = Object.keys(map)[0]; let bestD = Infinity
  for (const [k, v] of Object.entries(map)) { const d = Math.abs(v - val); if (d < bestD) { bestD = d; best = k } }
  return best
}

// ── cloud video length (dd29f359, Portplan Abschnitt 6) ──
// Review A2 (Runde 2): moved into video-duration.ts, the one file the
// booking path (useCloudCreate, PresetWorkshop) now reads too, so the
// picker and the booking can never name two different lists again. Kept
// re-exported here so composer-video-duration.test.ts's import path (and
// any other caller of this module) still resolves.
export { effectiveVideoDurations, snapToVideoDuration }
