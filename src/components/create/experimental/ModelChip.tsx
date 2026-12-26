import { PC_3D_MODEL } from '../../../lib/three/run-local-3d'
import { MAC_3D_MODELS } from '../../../lib/mac-3d'
import { isPictureFirstRun, pictureFirstPictureCredits } from '../../../lib/three/picture-first'
import { useCreateStore } from '../../../stores/createStore'
import {
  useCloudCatalogStore, cloudModelById, defaultCloudModel, opPickerModels, modelCostHint, shortCount,
  editCapableModels, animatePickerModels, videoPickerModels, studioOnlyImageModels,
  resolveCharacterModel, characterGenerationModels, videoTwin, videoPickOffLane,
} from '../../../stores/cloudCatalogStore'
import { DEFAULT_MODEL_IDS } from '../../../lib/render/cloud-models'
import { groupForPicker, sortByTier, tierGroup, tierMarks } from '../../../lib/render/model-tier'
import { localTier } from '../../../lib/render/local-model-tier'
import { intentPickerModels, intentRoles, createStudioCost, isStudioModel, studioIntentOf } from '../../../lib/render/create-studio'
import type { RenderOp } from '../../../lib/render/cloud-jobs'
import type { PresetModel } from '../../../lib/render/preset-models'
import { useSettingsStore } from '../../../stores/settingsStore'
import { useUIStore } from '../../../stores/uiStore'
import { useContentPolicy } from '../../../hooks/useContentPolicy'
import { Select, type SelectOption, type SelectTag } from '../ui/Select'
import { SWAP_MAIN_MODEL, swapMaxPeople } from '../../../lib/render/swap'
import { TYPE_LABEL } from './badges'
import { UNFILTERED_MARK_LABEL } from '../../../lib/unfiltered-mark'
import { useLocalPick } from './localPick'
import { useLocalModelFits } from '../../../hooks/useLocalModelFit'
import { vramFitLabel } from '../../../lib/vram-fit'
import { localModelLabel } from '../../../lib/local-model-name'
import { isMlxImageHost, mlxPickerFamily } from '../../../api/mlx-image'
import { TRAIN_BASES, isTrainBaseId, trainBaseBlock, trainBaseBlockShort } from '../../../lib/train-bases'
import { useGraphicsCardGb, useMacMemoryGb } from '../../../hooks/useGraphicsMemory'
import { ref2vRefusal, ref2vRowNote } from '../../../api/comfyui'

// Portplan P7: lipsync/music/extend/motion reach the Studio track through the
// SAME picker as their classic op-specialized twins, one list, matching what
// useCloudCreate.ts and CreditsMeter.tsx already resolve through.
// intentPickerModels() (create-studio.ts, P2) already merges both worlds;
// this only prices each row, since a PresetModel carries no `credits` field.
function pickerCostHint(m: PresetModel, musicDuration: number): string | undefined {
  const classic = cloudModelById(m.id)
  if (classic && !isStudioModel(m.id)) return modelCostHint(classic, m.op as RenderOp, m.op === 'music' ? musicDuration : undefined)
  return studioCostHint(m.id)
}

/** A Studio row prices from its own schema: no options chosen yet (this is the
 *  picker row, not the run), so the model's own baseline preview, the same
 *  figure studio-contract.ts's studioBaseCredits() would compute. */
function studioCostHint(id: string): string | undefined {
  return isStudioModel(id) ? `${shortCount(createStudioCost(id, {}, 100))} cr` : undefined
}

const CLOUD_BADGE: SelectTag = { label: 'Cloud' }
// C2: the measured mark (lib/unfiltered-mark) on models the provider ships with its own
// filter off (CloudModel.adult, web parity: the web app).
// The mark says what the MODEL can do and
// decides nothing itself: while the account's content policy still filters
// (anything but 'off'), it stays pale, since the account setting is the
// boundary, not the model. No adult vocabulary here, this surface sits on
// the payment domain.
// No accent since 2026-10-09: the accent belongs to the statement mark of the
// chat picker, this mark is the quiet one everywhere.
const noRefusalsBadge = (policyOff: boolean): SelectTag =>
  (policyOff ? { label: UNFILTERED_MARK_LABEL } : { label: UNFILTERED_MARK_LABEL, tone: 'quiet' })

// Local-mode discovery (2.5.8): hosted models ride at the bottom of the local
// picker as teaser rows — picking one opens the Cloud sheet instead of
// changing the selection. Value prefix keeps them apart from real checkpoints.

const TEASER_PREFIX = 'lu-cloud-teaser:'
const TEASER_ROWS = 4
/** The heading over the hosted rows at the end of the local picker. The list
 *  draws a heading only where the group changes, so rows without one ran on
 *  under "Older models" (the box, 03.10.2026). A hosted model is not an older
 *  one, with or without a tier from the server. */
export const CLOUD_GROUP = 'LU Cloud'

// Badge-aware model picker (replaces the raw <select>). Local backend lists
// the installed checkpoints; the cloud backend lists the hosted catalog
// (server-driven via cloudCatalogStore) and writes the cloud model slugs.
export function ModelChip() {
  const backend = useCreateStore((s) => s.backend)
  const intent = useCreateStore((s) => s.intent())
  if (backend === 'cloud') return <CloudModelChip />
  // Local 3D: on a Mac a pick of its own models (TripoSR, Stable Fast 3D),
  // each with its own setup; in ComfyUI the one model, TRELLIS.2, named.
  if (intent === '3d') return <LocalThreeDChip />
  return <LocalModelChip />
}

function LocalThreeDChip() {
  if (isMlxImageHost()) return <MacThreeDPicker />
  const name = PC_3D_MODEL
  return (
    <span
      className="inline-flex items-center gap-1.5 h-[var(--control-h-md)] px-3 rounded-lg border border-white/[0.08] t-control text-gray-300"
      title={`${name} on this machine. Local 3D is never filtered.`}
      data-testid="model-chip-3d"
    >
      {name}
    </span>
  )
}

/** The local 3D models of a Mac. Picking one that is not set up shows its
 *  setup card on the Stage (ThreeDStage), with the licence where it has one. */
function MacThreeDPicker() {
  const value = useCreateStore((s) => s.threeDMacModel)
  const setModel = useCreateStore((s) => s.setThreeDMacModel)
  const options: SelectOption[] = MAC_3D_MODELS.map((m) => ({
    value: m.id,
    label: m.name,
    sublabel: m.line,
    title: `${m.name} on this Mac`,
  }))
  return (
    <span data-testid="model-chip-3d-mac">
      <Select
        size="sm"
        align="right"
        className="min-w-[150px] max-w-[230px]"
        options={options}
        value={value}
        onChange={(v) => setModel(v === 'sf3d' ? 'sf3d' : 'triposr')}
        ariaLabel="3D model"
      />
    </span>
  )
}

function CloudModelChip() {
  const mode = useCreateStore((s) => s.mode)
  const intent = useCreateStore((s) => s.intent())
  const characterTab = useCreateStore((s) => s.characterTab)
  const selectedCharacter = useCreateStore((s) => s.selectedCharacter)
  const cloudImageModel = useCreateStore((s) => s.cloudImageModel)
  const cloudVideoModel = useCreateStore((s) => s.cloudVideoModel)
  const cloudOpModel = useCreateStore((s) => s.cloudOpModel)
  const setCloudImageModel = useCreateStore((s) => s.setCloudImageModel)
  const setCloudVideoModel = useCreateStore((s) => s.setCloudVideoModel)
  const setCloudOpModel = useCreateStore((s) => s.setCloudOpModel)
  // Subscribed, not read once: the music sublabel must follow the length
  // slider live so the shown price is the billed price (A3).
  const musicDuration = useCreateStore((s) => s.musicDuration)
  const swapPeople = useCreateStore((s) => s.swapFigures.length)
  const models = useCloudCatalogStore((s) => s.models)
  const contentPolicy = useContentPolicy()

  const isVideo = mode === 'video'
  const kind = isVideo ? 'video' : 'image'
  const characterUse = intent === 'character' && characterTab === 'use'
  // The 2.5.8 specialized intents pick from their op's own family (both
  // trainer kinds together for Character-Studio TRAIN) and store into
  // cloudOpModel. Character-Studio USE is its own thing: it picks a
  // GENERATION endpoint compatible with the trained LoRA's family, not a
  // trainer. A picker showing trainers there would be a lie (the web app main
  // 5be5dec3).
  const special =
    (intent === 'character' && !characterUse) || intent === 'lipsync' || intent === 'music' ||
    intent === 'extend' || intent === 'motion'
  // Portplan P7: lipsync/music/extend/motion reach the Studio track through
  // the SAME picker as their classic op-specialized twins.
  // intentPickerModels() (create-studio.ts, P2) already merges both worlds.
  const threeDWay = useCreateStore((s) => s.threeDWay)
  const pickIntent = studioIntentOf(intent, threeDWay)
  const roleIntent = !characterUse && intentRoles(pickIntent).length > 0
  const roleModels: PresetModel[] = roleIntent ? intentPickerModels(pickIntent) : []
  const characterModels = characterUse ? characterGenerationModels(selectedCharacter?.family ?? '') : []
  // List only the models that can run the current op — otherwise the picker
  // offers checkpoints that useCloudCreate silently swaps out at submit, so the
  // user's choice was a lie. Edit needs masked-img2img (flux-dev); Animate needs
  // i2v; Video needs t2v (absent flag = capable, so today's dual-capable fleet
  // lists in full, and a future t2v-only model that sets i2v:false is excluded).
  //
  // 02.10.2026 (Web-Paritaet): Edit, Video und Animate fuehren hinter den
  // klassischen Modellen die Studio-Modelle, die der Server kennt (siehe
  // cloudCatalogStore.studioEntries); Image fuehrt die Studio-Bildmodelle, die
  // in keinem klassischen Eintrag stehen. R5-58: Edit sieht auch die op-
  // spezialisierten Endpunkte (qwen-image-edit hat `ops: ['edit']`).
  const list =
    intent === 'edit' ? editCapableModels()
    : intent === 'animate' ? animatePickerModels()
    : intent === 'video' ? videoPickerModels()
    : intent === 'character' && !characterUse ? opPickerModels('lora-train')
    : kind === 'image' ? [...models.filter((m) => m.kind === 'image' && !m.ops), ...studioOnlyImageModels()]
    : models.filter((m) => m.kind === kind && !m.ops)
  const current = characterUse
    ? (resolveCharacterModel(selectedCharacter?.family ?? '', cloudOpModel) ?? '')
    : special || roleIntent
      ? cloudOpModel
      : (isVideo ? cloudVideoModel : cloudImageModel) || defaultCloudModel(kind)?.id || ''
  // Reflect the model the run will really use, so a leftover pick the current op
  // can't perform doesn't show as "selected".
  const roleOrCharacterIds = roleIntent ? roleModels : characterModels
  // Faellt die Wahl heraus, gilt das Standardmodell dieser Unterkategorie (wie in
  // modelForOp), und erst dahinter der erste Eintrag.
  const standard = intent === 'edit' ? DEFAULT_MODEL_IDS.edit : intent === 'animate' ? DEFAULT_MODEL_IDS.animate : (defaultCloudModel(kind)?.id ?? '')
  // Video and Animate: the pick's twin of the same family first (modelForOp).
  // A pick this tab cannot run and that has no twin stays shown, greyed, and
  // the Create button waits for another pick (videoPickOffLane, Composer).
  const videoOp = intent === 'animate' ? 'animate' as const : intent === 'video' ? 'generate' as const : null
  const offLane = videoOp && !roleIntent && !characterUse ? videoPickOffLane(videoOp, current) : undefined
  const twin = videoOp ? videoTwin(list, current) : undefined
  const value = roleIntent || characterUse
    ? (roleOrCharacterIds.some((m) => m.id === current) ? current : (roleOrCharacterIds[0]?.id ?? current))
    : list.some((m) => m.id === current) ? current : offLane ? offLane.id : twin ? twin
    : list.some((m) => m.id === standard) ? standard : (list[0]?.id ?? current)

  // The op this picker's models will run as, so the sublabel prices correctly
  // (a trainer bills a training run, not an image).
  const op: RenderOp =
    characterUse ? 'generate'
    : intent === 'character' ? 'lora-train'
    : intent === 'lipsync' ? 'lipsync'
    : intent === 'music' ? 'music'
    : intent === 'extend' ? 'extend'
    : intent === 'motion' ? 'motion'
    : intent === 'edit' ? 'edit'
    : intent === 'animate' ? 'animate'
    : 'generate'
  // Swap Character: the order is the recommendation (SCAIL 2 first), and a
  // model for fewer people than are marked stands greyed out with the reason.
  const swap = intent === 'swap_character'
  const swapTooMany = (id: string) => swap && swapPeople > swapMaxPeople(id)
  const swapLimitText = (id: string) => (swapMaxPeople(id) === 1 ? 'one person only' : `up to ${swapMaxPeople(id)} people`)
  const options: SelectOption[] = roleIntent
    // Swap and Scene keep the order of their role: it is the recommendation.
    ? (swap || intent === 'scene' ? roleModels.map((model) => ({ model, group: undefined as string | undefined })) : groupForPicker(roleModels)).map(({ model: m, group }) => ({
        value: m.id,
        label: m.label,
        // "Picture first" costs the picture and the model together.
        sublabel: pickIntent === '3d-text' && isPictureFirstRun('text', m.id)
          ? `${shortCount(createStudioCost(m.id, {}, 100) + pictureFirstPictureCredits(''))} cr`
          : swapTooMany(m.id) ? swapLimitText(m.id) : pickerCostHint(m, musicDuration),
        disabled: swapTooMany(m.id),
        group,
        tags: swap && m.id === SWAP_MAIN_MODEL ? [{ label: 'Recommended', tone: 'accent' as const }, ...tierMarks(m)] : tierMarks(m),
        badge: m.adult
          ? noRefusalsBadge(contentPolicy === 'off')
          : CLOUD_BADGE,
      }))
    : characterUse
      ? groupForPicker(characterModels).map(({ model: m, group }) => ({
          value: m.id,
          label: m.label,
          sublabel: modelCostHint(m, 'generate', undefined),
          group,
          tags: tierMarks(m),
          badge: m.adult
            ? noRefusalsBadge(contentPolicy === 'off')
            : CLOUD_BADGE,
        }))
      : groupForPicker(list).map(({ model: m, group }) => ({
          value: m.id,
          label: m.label,
          sublabel: isStudioModel(m.id) ? studioCostHint(m.id) : modelCostHint(m, op, op === 'music' ? musicDuration : undefined),
          // Nach Familie gruppiert, Beste zuerst, Aeltere gesammelt unten unter
          // einer Zwischenzeile, nichts verschwindet (lib/render/model-tier).
          // Die Marken stehen nur in der aufgeklappten Liste.
          group,
          tags: tierMarks(m),
          // adult models keep the standard Cloud badge everywhere EXCEPT the row
          // itself, where "No Filter" is strictly more informative, matching web.
          badge: m.adult
            ? noRefusalsBadge(contentPolicy === 'off')
            : CLOUD_BADGE,
        }))
  if (offLane) {
    options.unshift({
      value: offLane.id,
      label: offLane.label,
      sublabel: videoOp === 'animate' ? 'No start image' : 'Needs a start image',
      disabled: true,
    })
  }

  return (
    <Select
      size="sm"
      searchable
      // Swap Character: the list is wider (recommendation, the reason for a
      // greyed out model) and opens to the right, into the panel.
      align={swap ? 'left' : 'right'}
      className="min-w-[150px] max-w-[230px]"
      options={options}
      value={value}
      // "Use character" lists the models of the picked character's family.
      // With no character picked there is no list yet, and the bare
      // "Select..." asked for a model that cannot be chosen.
      placeholder={characterUse && !selectedCharacter ? 'Pick a character first' : undefined}
      onChange={(v) =>
        special || roleIntent || characterUse ? setCloudOpModel(v) : isVideo ? setCloudVideoModel(v) : setCloudImageModel(v)
      }
    />
  )
}

/** The Train tab of the local lane: the base model the run trains for.
 *  GH #210 (31.10.2026): the image model picker stood here with every image
 *  model and a tester picked Qwen-Image 2.1 as the training model while the
 *  trainer trained Z-Image alone. Since 3.1.4 this slot IS the training model,
 *  like in the cloud lane: the bases of lib/train-bases.ts, and a base this
 *  machine cannot train stays in the list, greyed, with the reason. */
function TrainBaseChip() {
  const trainBase = useCreateStore((s) => s.trainBase)
  const setTrainBase = useCreateStore((s) => s.setTrainBase)
  const isGenerating = useCreateStore((s) => s.isGenerating)
  const cardGb = useGraphicsCardGb()
  const macRamGb = useMacMemoryGb()
  const mac = isMlxImageHost()
  const options: SelectOption[] = TRAIN_BASES.map((b) => {
    const block = trainBaseBlock(b, mac, cardGb, macRamGb)
    // The card memory the recipe asks for, on a pickable row only: a greyed
    // row says its reason instead.
    const vram = mac || block ? undefined : `${b.vramGb.standard} GB${b.vramMeasured ? '' : ' est.'}`
    const nonCommercial = b.id === 'qwenimage21' || b.id === 'ideogram4'
    return {
      value: b.id,
      label: b.label,
      sublabel: trainBaseBlockShort(b, mac, cardGb, macRamGb) ?? b.license?.name ?? (b.id === 'zimage' ? 'Default' : undefined),
      title: block ?? b.license?.note ?? `${b.label}, Apache 2.0`,
      disabled: !!block,
      tags: [
        ...(vram ? [{ label: vram, tone: 'quiet' as const }] : []),
        ...(nonCommercial ? [{ label: 'Non-commercial', tone: 'quiet' as const }] : []),
      ],
    }
  })
  return (
    <span className="shrink-0" data-testid="train-base-picker">
      <Select
        size="sm"
        align="right"
        className="min-w-[150px] max-w-[230px]"
        options={options}
        value={trainBase}
        onChange={(v) => { if (!isGenerating && isTrainBaseId(v)) setTrainBase(v) }}
        ariaLabel="Base model to train for"
      />
    </span>
  )
}

function LocalModelChip() {
  const intent = useCreateStore((s) => s.intent())
  const characterTab = useCreateStore((s) => s.characterTab)
  if (intent === 'character' && characterTab !== 'use') return <TrainBaseChip />
  return <LocalModelPicker />
}

function LocalModelPicker() {
  const setImageModel = useCreateStore((s) => s.setImageModel)
  const setVideoModel = useCreateStore((s) => s.setVideoModel)
  const setLocalOpModel = useCreateStore((s) => s.setLocalOpModel)
  const teasersEnabled = useSettingsStore((s) => s.settings.cloudTeasersEnabled)
  const setCloudTeaser = useUIStore((s) => s.setCloudTeaser)
  const catalogModels = useCloudCatalogStore((s) => s.models)

  // Which model a run takes lives in localPick, shared with the waiting area.
  const { isVideo, laneList, list, value } = useLocalPick()
  const intent = useCreateStore((s) => s.intent())
  // A model that does not sit comfortably on the detected card says so on its
  // row, here, where it is picked. Never at the prompt field. A model that
  // fits, and a machine without a detected card, add nothing.
  const { cardGb, fitOf } = useLocalModelFits(list)
  const fitMarks = (name: string) => {
    const fit = fitOf(name)
    return fit === 'tight' || fit === 'big' ? [{ label: vramFitLabel(fit, cardGb) }] : []
  }

  // Beste oben mit der Marke "Best", Aeltere gesammelt unten unter "Older
  // models", der Rest in gewohnter Reihenfolge; nichts verschwindet. Die
  // lokalen Modelle bleiben in dieser Ordnung, nach Familie gruppiert werden
  // nur die Cloud-Listen oben. `value` oben haelt sich an die ungeordnete Liste, denn die
  // zeigt, welches Modell ein Lauf wirklich nimmt.
  // On the Mac a model's family is the one its catalogue id says, for the tag
  // and for the tier: the type alone called SD Turbo "SD 1.5" and sorted it
  // under "Older models" (api/mlx-image mlxPickerFamily).
  const mac = isMlxImageHost()
  const family = (m: { name: string }) => (mac && !isVideo && !laneList ? mlxPickerFamily(m.name) : null)
  const options: SelectOption[] = sortByTier(list.map((m) => ({ m, tier: localTier({ name: m.name, type: family(m)?.type ?? m.type }) }))).map(({ m, tier }) => ({
    value: m.name,
    // The catalogue's name for a file it knows (lib/local-model-name); any
    // other file as before.
    ...localModelLabel(m.name),
    // The whole name is the tooltip: the file name on Windows and Linux,
    // the catalogue name on the Mac. It is what is left where a name is cut
    // off after all (a narrow window, a very long file name).
    title: isVideo && intent === 'animate' && ref2vRefusal(m.name) ? `${m.name}\n${ref2vRefusal(m.name)}` : m.name,
    sublabel: isVideo ? ref2vRowNote(m.name, intent) : undefined,
    badge: { label: family(m)?.label ?? TYPE_LABEL[m.type] },
    group: tierGroup({ tier }),
    tags: [...tierMarks({ tier }), ...fitMarks(m.name)],
  }))
  // Discovery rows: a few hosted models of this kind at the list's tail.
  // Picking one opens the Cloud sheet; the local selection stays untouched.
  if (teasersEnabled && !laneList) {
    const kind = isVideo ? 'video' : 'image'
    for (const m of catalogModels.filter((c) => c.kind === kind && !c.ops).slice(0, TEASER_ROWS)) {
      options.push({
        value: `${TEASER_PREFIX}${m.id}`,
        label: m.label,
        sublabel: modelCostHint(m, 'generate'),
        badge: CLOUD_BADGE,
        group: CLOUD_GROUP,
      })
    }
  }

  return (
    <Select
      size="sm"
      searchable
      align="right"
      // A name ends in what tells two packs of one model apart ("… 4-bit",
      // "… 8-bit", "… Turbo 8-bit" on the Mac, "… (INT8)" or a quant
      // elsewhere), and 230 px cut exactly that off: "MLX Qwen-Im…" three
      // times (persona walk, Fund 17). The row has the room, so the chip may
      // take it, on every platform.
      className="min-w-[150px] max-w-[360px]"
      options={options}
      value={value}
      onChange={(v) => {
        if (v.startsWith(TEASER_PREFIX)) {
          setCloudTeaser({
            surface: 'create-model',
            kind: isVideo ? 'video' : 'image',
            modelId: v.slice(TEASER_PREFIX.length),
          })
          return
        }
        if (laneList) setLocalOpModel(v)
        else if (isVideo) setVideoModel(v)
        else {
          const m = list.find((x) => x.name === v)
          setImageModel(v, m?.type ?? 'unknown')
        }
      }}
    />
  )
}
