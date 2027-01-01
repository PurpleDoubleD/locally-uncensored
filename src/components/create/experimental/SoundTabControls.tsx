// The Sound tab (3.1.4, W67): speech in the voice of Voice from the words in
// the prompt field, and on a Mac Add Sound, sound for a silent clip. The runs
// are useCreate's speakLocally and addSoundLocally; the rules live in
// lib/local-speech and lib/add-sound.

import { useEffect, useRef, useState } from 'react'
import { Download, X } from 'lucide-react'
import { useCreateStore } from '../../../stores/createStore'
import { isMlxImageHost } from '../../../api/mlx-image'
import { getVideoStatus, installVideoModel, mlxVideoModelIdFor } from '../../../api/mlx-video'
import { SPEECH_LANGUAGES_LINE, soundWayShown, soundWays, type SoundWay } from '../../../lib/local-speech'
import {
  ADD_SOUND_ID, ADD_SOUND_LINE, addSoundModel, addSoundNeed, addSoundNeedLine, type AddSoundNeed,
} from '../../../lib/add-sound'
import { galleryLabelShort } from '../../../lib/render/gallery-label'
import { Segmented } from '../ui/Segmented'
import { Select, type SelectOption } from '../ui/Select'
import { Button } from '../ui/Button'
import { AudioEditPanel } from './AudioEditPanel'

const WAYS: { value: SoundWay; label: string; title: string }[] = [
  { value: 'speech', label: 'Speech', title: 'Your words, spoken in the voice you chose in Voice' },
  { value: 'video', label: 'Add Sound', title: 'Sound for a silent clip, from what the clip shows' },
  { value: 'edit', label: 'Edit Audio', title: 'A recording cut down to what you ask for, with less noise' },
]

export function SoundTabControls() {
  const way = useCreateStore((s) => s.soundWay)
  const setWay = useCreateStore((s) => s.setSoundWay)
  // Add Sound runs on the Mac's own video engine. A way this computer or
  // this release does not have is not offered, and one way needs no switch.
  const mac = isMlxImageHost()
  const ways = soundWays(mac)
  const shown = soundWayShown(way, mac)
  if (!shown) return null
  return (
    <div className="space-y-2" data-sound-tab>
      {ways.length > 1 && (
        <div className="flex justify-center">
          <Segmented<SoundWay> size="sm" layoutId="sound-way" ariaLabel="What to make" value={shown} onChange={setWay} options={WAYS.filter((w) => ways.includes(w.value))} />
        </div>
      )}
      {shown === 'speech' ? (
        <p className="t-control text-gray-500 text-center">{SPEECH_LANGUAGES_LINE}</p>
      ) : shown === 'edit' ? (
        <AudioEditPanel />
      ) : (
        <AddSoundPart />
      )}
    </div>
  )
}

const PICK_FILE = '__file__'
const PICKED = '__picked__'

function AddSoundPart() {
  const clip = useCreateStore((s) => s.soundClip)
  const setClip = useCreateStore((s) => s.setSoundClip)
  const setReady = useCreateStore((s) => s.setSoundAddReady)
  const busy = useCreateStore((s) => s.isGenerating)
  const videoModels = useCreateStore((s) => s.videoModelList)
  const gallery = useCreateStore((s) => s.gallery)
  const [lora, setLora] = useState<boolean | null>(null)
  const [asked, setAsked] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // Whether the LoRA is on disk, read when the part opens and after a
  // download it started.
  useEffect(() => {
    let alive = true
    getVideoStatus().then((s) => { if (alive) setLora(s.foleyInstalled === true) }).catch(() => { if (alive) setLora(false) })
    return () => { alive = false }
  }, [asked])

  const need: AddSoundNeed | null = lora === null ? null : addSoundNeed(videoModels, lora)
  const ready = lora !== null && need === null
  useEffect(() => { setReady(ready) }, [ready, setReady])
  useEffect(() => () => setReady(false), [setReady])

  const clips = gallery
    .filter((g) => g.type === 'video' && !!g.localPath && !g.unavailable)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, 30)
  const options: SelectOption[] = [
    ...(clip?.blob ? [{ value: PICKED, label: clip.name, sublabel: 'Picked file' }] : []),
    ...clips.map((g) => ({ value: g.localPath as string, label: galleryLabelShort(g, 44), group: 'Your clips' })),
    { value: PICK_FILE, label: 'Pick a file…', sublabel: 'MP4, MOV or WebM' },
  ]

  const get = (id: string, part?: 'talking') => {
    setAsked(`${id}-${Date.now()}`)
    void installVideoModel(id, part).catch((e) => useCreateStore.getState().setError(e instanceof Error ? e.message : String(e)))
  }
  const model = addSoundModel(videoModels)
  const modelId = model ? mlxVideoModelIdFor(model.name) : null

  return (
    <div className="space-y-2" data-add-sound data-file-drop>
      <input
        ref={fileRef}
        type="file"
        accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) setClip({ name: f.name, blob: f })
          e.target.value = ''
        }}
      />
      {need ? (
        <div className="flex items-center justify-center gap-2 flex-wrap">
          <p className="t-control text-gray-400 text-center max-w-[520px]">{addSoundNeedLine(need)}</p>
          {need.kind === 'full' && modelId && (
            <Button size="sm" icon={Download} disabled={busy} onClick={() => get(modelId, 'talking')}>Get it</Button>
          )}
          {need.kind === 'lora' && (
            <Button size="sm" icon={Download} disabled={busy} onClick={() => get(ADD_SOUND_ID)}>Get Add Sound</Button>
          )}
        </div>
      ) : (
        <>
          <div className="flex items-center justify-center gap-2">
            <div className="w-72">
              <Select
                size="sm"
                ariaLabel="Clip that gets sound"
                placeholder="Pick the clip that gets sound"
                options={options}
                value={clip?.path ?? (clip?.blob ? PICKED : '')}
                onChange={(v) => {
                  if (v === PICK_FILE) { fileRef.current?.click(); return }
                  if (v === PICKED) return
                  const g = clips.find((x) => x.localPath === v)
                  if (g) setClip({ name: galleryLabelShort(g, 44), path: v })
                }}
              />
            </div>
            {clip && (
              <button onClick={() => setClip(null)} disabled={busy} className="p-1 text-gray-500 hover:text-gray-300" title="Remove the clip" aria-label="Remove the clip">
                <X size={12} />
              </button>
            )}
          </div>
          <p className="t-control text-gray-500 text-center">{ADD_SOUND_LINE}</p>
        </>
      )}
    </div>
  )
}
