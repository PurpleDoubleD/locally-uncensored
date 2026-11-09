// C55: two or three trained characters in one picture. Under the character
// note of the Image tab: "Add another character" turns the chip's character
// into the first of a cast; every member gets a place (left, center, right)
// and a prompt of its own, and the prompt field below describes the scene.
// With no second character the panel is one quiet link and nothing changes.
import { useEffect, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { useCreateStore } from '../../../stores/createStore'
import { isMlxImageHost } from '../../../api/mlx-image'
import { classifyModel } from '../../../api/comfyui'
import { CHARACTER_AREAS, type CharacterArea } from '../../../api/character-regions'
import { listLocalCharacters, type CharacterRef } from '../../../lib/characters'
import { MAX_CAST, castRegions, castRunProblem, castable } from '../../../lib/character-cast'
import { characterBaseModel } from '../../../lib/character-base'
import { characterLoraFile } from '../../../lib/character-ref'
import { HINWEIS_TEXT } from '../../../lib/hinweis'
import { Segmented } from '../ui/Segmented'
import { Select } from '../ui/Select'
import { cn } from '../ui/cn'
import { useLocalPick } from './localPick'

const AREA_LABEL: Record<CharacterArea, string> = { left: 'Left', center: 'Center', right: 'Right' }
const AREA_OPTIONS = CHARACTER_AREAS.map((a) => ({ value: a, label: AREA_LABEL[a] }))

/** True where a cast is offered: the Image tab on ComfyUI with a ComfyUI
 *  character on the chip. */
export function castShown(backend: string, intent: string, lead: CharacterRef | null, mac = isMlxImageHost()): boolean {
  return backend === 'local' && !mac && intent === 'image' && castable(lead)
}

function CastRow({ index, character, area, prompt, choices, onPick, onArea, onPrompt, onRemove }: {
  index: number
  character: CharacterRef
  area: CharacterArea
  prompt: string
  /** The characters this row may switch to; empty for the chip's own row. */
  choices: CharacterRef[]
  onPick?: (id: string) => void
  onArea: (a: CharacterArea) => void
  onPrompt: (text: string) => void
  onRemove: () => void
}) {
  return (
    <div data-testid={`cast-row-${index}`} className="flex flex-wrap items-center gap-2">
      {onPick && choices.length > 0 ? (
        <Select
          size="sm"
          ariaLabel={`Character ${index + 1}`}
          className="min-w-[110px] max-w-[160px]"
          value={character.id}
          options={choices.map((c) => ({ value: c.id, label: c.name, title: `Trigger word: ${c.triggerWord}` }))}
          onChange={onPick}
        />
      ) : (
        <span className="t-control text-gray-200 min-w-[110px] max-w-[160px] truncate px-1" title={`Trigger word: ${character.triggerWord}`}>
          {character.name}
        </span>
      )}
      <Segmented
        size="sm"
        ariaLabel={`Place of ${character.name}`}
        layoutId={`cast-area-${index}`}
        options={AREA_OPTIONS}
        value={area}
        onChange={onArea}
      />
      <input
        type="text"
        value={prompt}
        onChange={(e) => onPrompt(e.target.value)}
        placeholder={`What ${character.name} looks like or does`}
        aria-label={`Prompt for ${character.name}`}
        className="t-body flex-1 min-w-[160px] h-[var(--control-h-sm)] px-2.5 rounded-[var(--radius-control)] bg-white/[0.03] border border-white/[0.06] focus:border-white/15 outline-none text-gray-100 placeholder:text-gray-600"
      />
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${character.name} from the picture`}
        title={`Remove ${character.name}`}
        className="h-[var(--control-h-sm)] w-[var(--control-h-sm)] inline-flex items-center justify-center rounded-[var(--radius-control)] text-gray-500 hover:text-white hover:bg-white/[0.06]"
      >
        <X size={13} />
      </button>
    </div>
  )
}

export function CastPanel() {
  const backend = useCreateStore((s) => s.backend)
  const intent = useCreateStore((s) => s.intent())
  const lead = useCreateStore((s) => s.selectedCharacter)
  const castLead = useCreateStore((s) => s.castLead)
  const extras = useCreateStore((s) => s.castExtras)
  const charactersVersion = useCreateStore((s) => s.charactersVersion)
  const loraKey = useCreateStore((s) => s.loraListKey)
  const imageModelList = useCreateStore((s) => s.imageModelList)
  const setImageModel = useCreateStore((s) => s.setImageModel)
  const { list, value } = useLocalPick()
  const shown = castShown(backend, intent, lead)
  const [chars, setChars] = useState<CharacterRef[]>([])

  useEffect(() => {
    if (!shown) return
    let live = true
    listLocalCharacters()
      .then((l) => { if (live) setChars(l.filter(castable)) })
      .catch(() => { if (live) setChars([]) })
    return () => { live = false }
  }, [shown, charactersVersion, loraKey])

  if (!shown || !lead) return null
  const used = new Set([lead.id, ...extras.map((e) => e.character.id)])
  const free = chars.filter((c) => !used.has(c.id))
  const store = useCreateStore.getState

  if (extras.length === 0) {
    // Nothing to add with only one trained character.
    if (free.length === 0) return null
    return (
      <div className="flex justify-center">
        <button
          type="button"
          data-testid="cast-add"
          onClick={() => store().addCastExtra(free[0])}
          className="t-label inline-flex items-center gap-1 text-gray-500 hover:text-gray-200"
        >
          <Plus size={12} /> Add another character to this picture
        </button>
      </div>
    )
  }

  const regions = castRegions(lead, castLead, extras, () => 1) ?? []
  const imageType = list.find((m) => m.name === value)?.type ?? classifyModel(value)
  const problem = castRunProblem(regions, { intent, mac: false, imageModelType: imageType })
  const base = characterBaseModel(characterLoraFile(lead) ?? '', imageModelList, value)

  return (
    <div data-testid="cast-panel" className="space-y-2 rounded-[var(--radius-panel)] border border-white/[0.06] p-2.5">
      <CastRow
        index={0}
        character={lead}
        area={castLead.area}
        prompt={castLead.prompt}
        choices={[]}
        onArea={(area) => store().setCastLead({ area })}
        onPrompt={(prompt) => store().setCastLead({ prompt })}
        // Taking the chip's character out leaves the next one on the chip.
        onRemove={() => {
          const [next, ...rest] = store().castExtras
          store().setSelectedCharacter(next.character)
          store().setCastLead({ area: next.area, prompt: next.prompt })
          useCreateStore.setState({ castExtras: rest })
        }}
      />
      {extras.map((e, i) => (
        <CastRow
          key={`${e.character.id}-${i}`}
          index={i + 1}
          character={e.character}
          area={e.area}
          prompt={e.prompt}
          choices={[e.character, ...free]}
          onPick={(id) => {
            const c = chars.find((x) => x.id === id)
            if (c) store().updateCastExtra(i, { character: c })
          }}
          onArea={(area) => store().updateCastExtra(i, { area })}
          onPrompt={(prompt) => store().updateCastExtra(i, { prompt })}
          onRemove={() => store().removeCastExtra(i)}
        />
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={cn('t-label', HINWEIS_TEXT.ruhig)}>
          Each character gets its own part of the picture. The prompt below describes the scene.
        </p>
        {extras.length < MAX_CAST - 1 && free.length > 0 && (
          <button
            type="button"
            data-testid="cast-add"
            onClick={() => store().addCastExtra(free[0])}
            className="t-label inline-flex items-center gap-1 text-gray-500 hover:text-gray-200"
          >
            <Plus size={12} /> Add character ({extras.length + 1}/{MAX_CAST})
          </button>
        )}
      </div>
      {problem && (
        <p role="alert" data-testid="cast-problem" className={cn('t-label flex items-center gap-2 flex-wrap', HINWEIS_TEXT.fehler)}>
          {problem}
          {base && base.name !== value && imageType !== 'zimage' && (
            <button onClick={() => setImageModel(base.name, base.type)} className="underline text-gray-300 hover:text-white">
              Switch model
            </button>
          )}
        </p>
      )}
    </div>
  )
}
