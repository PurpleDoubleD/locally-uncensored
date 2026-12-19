/**
 * K14 On your computer. Sheet "create-computer", opened from the composer of
 * "My computer" (ComputerSurface.tsx).
 *
 * The model list and the fields come from the computer (`capabilities`,
 * one simple JSON schema per kind): what to leave out, width, height, steps,
 * seed, how many. An empty number means "the computer decides". No price,
 * no time: the computer is the user's own.
 */
import { useState } from 'react'
import { Dices, Monitor, Search } from 'lucide-react'
import { LORA_SLIDER_MAX, LORA_SLIDER_MIN, LORA_STRENGTH_STEP } from '../../../lib/lora-strength'
import { MAX_JOB_LORAS } from '../../remote/desktopCreate'
import { COMPUTER_STRINGS as C, CREATE_STRINGS as T } from '../../strings/create'
import { useSheet } from '../../nav'
import { useCreateSource } from './parts/computer-source'
import { TOOL_ICON } from './parts/ui'
import { Button, Field, ListGroup, Notice, NumberField, Row, Segmented, Sheet, Slider, TextArea } from '../../ui'
import type { ComputerField, ComputerModel } from '../../remote/desktopCreate'
import { fitNumber, framesAsSeconds, loraLabel, modelFor, settingFields, shownFrames, shownValue, sizeNote, useComputerForm } from './parts/computer-form'
import { useComputerRun } from './parts/computer-run'
import { useComputerTool } from './parts/computer-use'

function NumberRow({ f, disabled, model }: { f: ComputerField; disabled: boolean; model: ComputerModel | null }) {
  const values = useComputerForm((s) => s.values)
  const setValue = useComputerForm((s) => s.setValue)
  const title = C.fieldTitle(f.key, f.title)
  if (f.key === 'count' && f.maximum !== undefined && f.maximum > 1 && f.maximum <= 4) {
    const v = String(shownValue(f, values) ?? 1)
    const options = Array.from({ length: f.maximum }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))
    return (
      <div className="m-k-sec" data-testid="m-create-computer-field-count">
        <div className="m-label">{C.count}</div>
        <Segmented label={C.count} options={options} value={v} onChange={(x) => setValue('count', Number(x))} testid="m-create-computer-count" />
      </div>
    )
  }
  if (f.key === 'count') return null
  // A fixed list (upscale `factor`) has its choice on the stage.
  if (f.enumNumbers) return null
  const min = f.minimum ?? 0
  const max = f.maximum ?? Number.MAX_SAFE_INTEGER
  const field = (
    <NumberField
      label={title}
      showLabel
      hint={values[f.key] === undefined ? (f.key === 'seed' ? C.seedRandom : C.defaultValue) : undefined}
      integer
      min={min}
      max={max}
      step={f.multipleOf ?? 1}
      value={shownValue(f, values, model) ?? min}
      onChange={(n: number) => setValue(f.key, fitNumber(f, n))}
      disabled={disabled}
      testid={`m-create-computer-${f.key}`}
    />
  )
  // A77 (GH #273): a seed once typed went out as a fixed seed for good. No
  // value is what means random, so this puts it back to none.
  if (f.key === 'seed' && values.seed !== undefined) {
    return (
      <div className="m-k-sec" data-testid="m-create-computer-field-seed">
        {field}
        <Button variant="link" compact icon={Dices} disabled={disabled} onPress={() => setValue('seed', undefined)} testid="m-create-computer-seed-random">
          {C.seedBackToRandom}
        </Button>
      </div>
    )
  }
  return (
    <div className="m-k-sec" data-testid={`m-create-computer-field-${f.key}`}>
      {field}
    </div>
  )
}

/**
 * GH #287: how long a clip runs, on the grid and in the range the computer
 * gave the model (the Frames slider of Create on the desktop, cut to what a
 * run from the phone can make). Untouched, the computer makes its usual length.
 */
function LengthRow({ model, disabled }: { model: ComputerModel; disabled: boolean }) {
  const values = useComputerForm((s) => s.values)
  const setValue = useComputerForm((s) => s.setValue)
  const range = model.frames!
  return (
    <div className="m-k-sec" data-testid="m-create-computer-field-frames">
      <Slider
        label={C.length}
        value={shownFrames(model, values) ?? range.default}
        min={range.min}
        max={range.max}
        step={range.step}
        format={(v) => C.lengthValue(v, framesAsSeconds(v, range.fps))}
        onChange={(v) => setValue('frames', v)}
        disabled={disabled}
      />
    </div>
  )
}

/** From this many LoRAs on, a search field filters the list. */
const LORA_SEARCH_FROM = 9

/**
 * A76 (GH #272): the LoRAs of the computer that fit the picked model, as the
 * stack of Create on the desktop: a switch each, and a strength for each one
 * that is on. Only names the computer listed; it checks them again.
 */
function LoraSection({ listed, disabled }: { listed: string[]; disabled: boolean }) {
  const picks = useComputerForm((s) => s.loras)
  const toggle = useComputerForm((s) => s.toggleLora)
  const setStrength = useComputerForm((s) => s.setLoraStrength)
  const [query, setQuery] = useState('')
  if (listed.length === 0) {
    return (
      <div className="m-k-sec" data-testid="m-create-computer-loras-none">
        <div className="m-label">{C.loras}</div>
        <p className="m-hint">{C.lorasNone}</p>
      </div>
    )
  }
  const on = picks.filter((p) => listed.includes(p.name))
  const full = on.length >= MAX_JOB_LORAS
  const q = query.trim().toLowerCase()
  // A LoRA that is on stays in the list while a search hides the rest.
  const rows = q ? listed.filter((n) => loraLabel(n).toLowerCase().includes(q) || on.some((p) => p.name === n)) : listed
  return (
    <>
      {listed.length >= LORA_SEARCH_FROM ? (
        <div className="m-k-sec">
          <Field label={C.lorasSearch} hideLabel type="search" icon={Search} clearable value={query} onChange={setQuery} placeholder={C.lorasSearch} testid="m-create-computer-loras-search" />
        </div>
      ) : null}
      <ListGroup title={C.loras} testid="m-create-computer-loras">
        {rows.map((n) => {
          const checked = on.some((p) => p.name === n)
          return (
            <Row
              key={n}
              title={loraLabel(n)}
              switch={{ checked, onChange: () => toggle(n) }}
              disabled={disabled || (full && !checked)}
              disabledReason={full && !checked ? C.lorasFull(MAX_JOB_LORAS) : undefined}
              testid="m-create-computer-lora"
            />
          )
        })}
        {rows.length === 0 ? <Row title={C.lorasNoMatch} testid="m-create-computer-loras-nomatch" /> : null}
      </ListGroup>
      {on.map((p) => (
        <div className="m-k-sec" key={p.name} data-testid="m-create-computer-lora-strength">
          <Slider
            label={C.loraStrength(loraLabel(p.name))}
            value={Math.min(LORA_SLIDER_MAX, Math.max(LORA_SLIDER_MIN, p.strength))}
            min={LORA_SLIDER_MIN}
            max={LORA_SLIDER_MAX}
            step={LORA_STRENGTH_STEP}
            format={(v) => v.toFixed(2)}
            onChange={(v) => setStrength(p.name, v)}
            disabled={disabled}
          />
        </div>
      ))}
    </>
  )
}

export default function ComputerSettingsSheet() {
  const { caps, kind, info, row, tool } = useComputerTool()
  const setTool = useCreateSource((st) => st.setTool)
  const setSource = useCreateSource((st) => st.setSource)
  const { close } = useSheet()
  const form = useComputerForm()
  const run = useComputerRun((s) => s.view)
  const busy = run === 'sending' || run === 'running' || run === 'loading'
  const model = modelFor(info, form.models[kind])
  const fields = settingFields(info)
  const note = sizeNote(info, form, kind)
  return (
    <Sheet title={C.settingsTitle} testid="m-create-computer-sheet">
      {/* Prompt v2 (14.11.2026): the tool row above the field and the source chip live here now. */}
      <ListGroup title={T.run.what} role="radiogroup" testid="m-create-computer-tools">
        {row.map((t) => (
          <Row
            key={t.id}
            icon={TOOL_ICON[t.id]}
            title={t.available ? T.tool[t.id].name : `${T.tool[t.id].name}. ${C.unavailableMark}`}
            radio={{ checked: t.id === tool, onSelect: () => setTool(t.id) }}
            disabled={busy}
            testid={`m-create-computer-tool-${t.id}`}
          />
        ))}
      </ListGroup>
      <ListGroup>
        <Row
          title={T.run.runsOn}
          icon={Monitor}
          value={C.computer}
          subtitle={C.useCloud}
          disabled={busy}
          onPress={() => {
            close()
            setSource('cloud')
          }}
          testid="m-create-source-cloud"
        />
      </ListGroup>
      {caps.state !== 'ok' ? (
        <div className="m-k-sec">
          <Notice testid="m-create-computer-sheet-wait">{caps.state === 'error' ? caps.message : C.loading}</Notice>
        </div>
      ) : null}
      {info && info.models.length > 0 ? (
        <ListGroup title={C.model} role="radiogroup" testid="m-create-computer-models">
          {info.models.map((m) => (
            <Row
              key={m.id}
              icon={Monitor}
              title={m.name}
              radio={{ checked: model?.id === m.id, onSelect: () => form.setModel(kind, m.id) }}
              disabled={busy}
              testid="m-create-computer-model-row"
            />
          ))}
        </ListGroup>
      ) : null}
      {(kind === 'image' || kind === 'image-to-image') && tool !== 'character' && model?.loras ? <LoraSection listed={model.loras} disabled={busy} /> : null}
      {fields.some((f) => f.key === 'negative') ? (
        <div className="m-k-sec">
          <TextArea label={C.negative} value={form.negative} placeholder={C.negativePlaceholder} onChange={form.setNegative} rows={2} disabled={busy} testid="m-create-computer-negative" />
        </div>
      ) : null}
      {(kind === 'video' || kind === 'image-to-video') && model?.frames ? <LengthRow model={model} disabled={busy} /> : null}
      {fields.filter((f) => f.type === 'integer').map((f) => (
        <NumberRow key={f.key} f={f} disabled={busy} model={model} />
      ))}
      {note ? (
        <div className="m-k-sec">
          <Notice variant="warn" testid="m-create-computer-size-note">
            {note}
          </Notice>
        </div>
      ) : null}
    </Sheet>
  )
}
