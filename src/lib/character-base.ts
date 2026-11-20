// GH #161 (2026-10-12): a character trained for Z Image was picked under
// "Use character" while a Qwen image model was selected. The model stayed, the
// run left the character out with a line that was gone a second later, and
// the image showed somebody else. This file decides which installed model a
// local character runs on, and what a run says when it cannot.
import { TRAINER_BASE_FILES, parseLocalCharacterLora } from '../api/trainer'
import { trainBase } from './train-bases'
import type { ClassifiedModel, ModelType } from '../api/comfyui'
import { knownLora } from './lora-stack'

type ListedModel = Pick<ClassifiedModel, 'name' | 'type'> & Partial<Pick<ClassifiedModel, 'loraFamily'>>

/** The model family a local character was trained for, with its label. */
export function characterFamily(file: string): { family: ModelType; label: string } | null {
  if (!parseLocalCharacterLora(file)) return null
  const known = knownLora(file)
  return known ? { family: known.family, label: known.familyLabel.replace('-', ' ') } : null
}

const fileOf = (name: string) => name.replace(/^.*[\\/]/, '').toLowerCase()

/** The family a listed model belongs to for a character. A Mac lists FLUX.2
 *  Klein under Create's 1024 px value set ('sdxl', see `mlxModelType`) and
 *  names the family it runs LoRAs of (`loraFamily`); a FLUX.2 Klein
 *  character (3.1.4) runs on it. Elsewhere the listed type is the family. */
export function listedFamily(m: ListedModel): ModelType {
  return m.loraFamily ?? m.type
}

/**
 * The installed model a character runs on, or null when none of its family is
 * installed. The picked model stays when it already fits. Otherwise the file
 * the trainer trained on comes first, then any model of the family.
 */
export function characterBaseModel<T extends ListedModel>(file: string, list: T[], current: string): T | null {
  const family = characterFamily(file)?.family
  if (!family) return null
  const fitting = list.filter((m) => listedFamily(m) === family)
  // 3.1.4: a family can hold more than the trained model (FLUX.2 dev beside
  // Klein 4B, Krea 2 Raw beside Turbo): the base's own file comes first.
  const base = parseLocalCharacterLora(file)?.base ?? 'zimage'
  if (base === 'zimage') {
    return fitting.find((m) => m.name === current)
      ?? fitting.find((m) => fileOf(m.name) === TRAINER_BASE_FILES[0].filename)
      ?? fitting[0]
      ?? null
  }
  const runsOn = trainBase(base).runsOn
  return fitting.find((m) => m.name === current && fileOf(m.name).startsWith(runsOn))
    ?? fitting.find((m) => fileOf(m.name).startsWith(runsOn))
    ?? fitting.find((m) => m.name === current)
    ?? fitting[0]
    ?? null
}

/**
 * Why a run with this character cannot start on this model, or null when it
 * can. A model the app could not classify is let through: that would be a
 * guess about the model.
 */
export function characterRunBlock(file: string, modelType: ModelType, installed: boolean, loraFamily?: ModelType): string | null {
  const family = characterFamily(file)
  const type = loraFamily ?? modelType
  if (!family || type === family.family || modelType === 'unknown') return null
  return installed
    ? `This character was trained for ${family.label}. Pick a ${family.label} model to use it.`
    : `This character was trained for ${family.label}, and no ${family.label} model is installed. Get one in the Model Manager to use it.`
}
