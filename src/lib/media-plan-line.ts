// What a picture or clip from the chat will be made with, in one line, for
// the approval and the tool's own card: "Juggernaut-XL_v9 · 1440 × 2560 ·
// LoRA watercolor_v2 0.8". Read with the rules the run follows
// (lib/media-ask, lib/create-for-chat, lib/chat-image-size), from what is
// known before it starts. Nothing is asked of an engine here.

import { MODEL_TYPE_DEFAULTS } from '../stores/createStore'
import { classifyModel, type ClassifiedModel } from '../api/comfyui'
import { useCreateStore } from '../stores/createStore'
import { isMlxImageHost } from '../api/mlx-image'
import { imageFromCreate, videoFromCreate } from './create-for-chat'
import { chatImageFrame } from './chat-image-size'
import { groundMediaArgs, type MediaAsk } from './media-ask'
import { loraToolArgs, modelIsTheDefault } from './media-tool-args'
import { askedLoraNames } from './mac-tool-loras'
import { defaultLoraStrength } from './lora-strength'
import { portraitFrame, wantsFullFigure } from './subject-framing'

const short = (file: string) => file.replace(/^.*[\\/]/, '').replace(/\.(safetensors|ckpt|pt|gguf|bin|sft)$/i, '')
const norm = (s: string) => short(s).toLowerCase().replace(/[^a-z0-9]+/g, '')

/** The installed model a name means, as far as Create's list knows it. */
function named(name: string, list: ClassifiedModel[], picked: string): { name: string; type: ClassifiedModel['type'] } {
  const fits = list.filter((m) => norm(m.name).includes(norm(name)))
  const hit = fits.find((m) => m.name === picked) ?? fits[0]
  return hit ?? { name, type: classifyModel(name) }
}

export function mediaPlanLine(toolName: string, args: Record<string, unknown>, ask?: MediaAsk): string | null {
  if (toolName !== 'image_generate' && toolName !== 'video_generate') return null
  const image = toolName === 'image_generate'
  const s = useCreateStore.getState()
  const a: Record<string, unknown> = groundMediaArgs(args, ask).args
  Object.assign(a, loraToolArgs(a))
  if (modelIsTheDefault(a.model)) delete a.model
  const fromPicture = [a.inputImage, a.input_image, a.image].some((v) => typeof v === 'string' && v)
  const picked = image ? s.imageModel : s.videoModel
  const model = typeof a.model === 'string' ? named(a.model, image ? s.imageModelList : s.videoModelList, picked)
    : typeof a.character === 'string' ? null
    : picked ? { name: picked, type: image ? s.imageModelType : classifyModel(picked) } : null
  const same = model?.name === picked && !!picked
  const parts: string[] = []
  if (typeof a.character === 'string') parts.push(`character ${a.character}`)
  if (model) parts.push(short(model.name))
  else if (typeof a.character !== 'string') parts.push('no model picked in Create')

  const lane = image ? imageFromCreate(fromPicture) : videoFromCreate(fromPicture)
  if (image && !fromPicture && model) {
    const own = MODEL_TYPE_DEFAULTS[model.type] ?? MODEL_TYPE_DEFAULTS.unknown
    const f = chatImageFrame({
      args: a, own, create: imageFromCreate(false), sameModel: same, sameFamily: model.type !== 'unknown' && model.type === s.imageModelType,
      portrait: !isMlxImageHost() && typeof a.prompt === 'string' && wantsFullFigure(a.prompt) ? portraitFrame(own.width) : null,
    })
    parts.push(`${Number(a.width ?? f.width)} × ${Number(a.height ?? f.height)}`)
  } else if (!image) {
    if (a.width != null && a.height != null) parts.push(`${Number(a.width)} × ${Number(a.height)}`)
    const clip = videoFromCreate(fromPicture)
    const seconds = typeof a.seconds === 'number' ? a.seconds
      : same && clip.frames && clip.fps ? Math.round((clip.frames / clip.fps) * 10) / 10 : null
    if (seconds) parts.push(`${seconds} s`)
  }
  if (fromPicture) parts.push(image ? 'changes a picture' : 'from a picture')
  if (typeof a.steps === 'number') parts.push(`${a.steps} steps`)

  const names = askedLoraNames(a.lora)
  const strengths = [a.loraStrength].flat()
  const loras = names.length > 0
    ? names.map((name, i) => ({ name, strength: Number((Array.isArray(a.loraStrength) ? strengths[i] : strengths[0]) ?? s.loraStrengths[name] ?? defaultLoraStrength(name)) }))
    : same ? lane.loras : []
  for (const l of loras) parts.push(`LoRA ${short(l.name)} ${l.strength}`)
  return parts.join(' · ')
}
