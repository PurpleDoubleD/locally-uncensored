/**
 * Das Register nimmt Studio-Modelle aus dem Live-Katalog auf (3.1.9, Auftrag
 * vom 22.12.2026): Desktop Create > Video zeigte 7 Cloud-Modelle, das Web 16,
 * weil der Desktop nur Modelle seiner eingebauten Liste zeigte.
 *
 * - Ein bekanntes Modell nimmt den Preis des Katalogs (was der Server bucht).
 * - Ein unbekanntes Modell kommt dazu, wenn der Server es ganz beschreibt
 *   (`studio`: Eingaben, Startwerte, Regeln) und die App jede Eingabe schicken
 *   kann. Sonst bleibt es draussen: lieber nicht zeigen als falsch schicken.
 *
 * Nichts geht ins Netz.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  KNOWN_INPUT_PARAMS, STUDIO_MODELS, STUDIO_MODELS_WITH_RETIRED, registerLiveStudioModels, studioBaseCredits,
  studioOptions, studioSchema, type LiveStudioEntry,
} from '../studio-contract'
import { studioImageToVideo, studioTextToVideo } from '../studio-roles'
import { useCloudCatalogStore, videoPickerModels } from '../../../stores/cloudCatalogStore'
import { neuerServer } from './fixtures/test-catalogs'
import { intentTakesPrompt } from '../../../components/create/experimental/intents'

/** A catalogue entry for a model the app does not know, built like the
 *  server would describe it: Wan 3.0's text to video under a new id. */
function neu(id: string, over: Partial<LiveStudioEntry> & { studio?: Record<string, unknown> } = {}): LiveStudioEntry {
  const vorbild = STUDIO_MODELS['wan-3.0-t2v']
  return {
    id,
    label: 'Neues Modell',
    kind: 'video',
    tier: 'best',
    weights: 'open',
    quote_required: true,
    api_schema: studioSchema('wan-3.0-t2v'),
    pricing: vorbild.price,
    studio: { inputs: { ...vorbild.inputs }, defaults: { ...vorbild.defaults } },
    ...over,
  }
}

afterEach(() => {
  registerLiveStudioModels([])
})

describe('ein Modell, das die App nicht kennt', () => {
  it('kommt aus dem Katalog dazu und steht im Video-Waehler', () => {
    expect(registerLiveStudioModels([neu('neu-t2v')])).toEqual(['neu-t2v'])
    expect(STUDIO_MODELS['neu-t2v']).toMatchObject({ label: 'Neues Modell', kind: 'video', tier: 'best', weights: 'open' })
    expect(studioTextToVideo()).toContain('neu-t2v')
    expect(studioImageToVideo()).not.toContain('neu-t2v')
    // Preis und Felder kommen aus dem Katalog, die Regeln aus der App.
    expect(studioBaseCredits('neu-t2v')).toBe(studioBaseCredits('wan-3.0-t2v'))
    expect(studioOptions('neu-t2v', 'a cat', {})).toEqual(studioOptions('wan-3.0-t2v', 'a cat', {}))
    // Ueber den Speicher, wie die App den Katalog wirklich liest.
    useCloudCatalogStore.getState().setCatalog({
      models: [...neuerServer(), { ...neu('neu-t2v') } as never],
      ops: null as never, voice: null as never, media_live: true, tier: 'pro', monthly_credits: 0,
    })
    expect(videoPickerModels().map((m) => m.id)).toContain('neu-t2v')
  })

  it('geht wieder, wenn der Katalog es nicht mehr nennt', () => {
    registerLiveStudioModels([neu('neu-t2v')])
    registerLiveStudioModels([])
    expect(STUDIO_MODELS['neu-t2v']).toBeUndefined()
    expect(STUDIO_MODELS_WITH_RETIRED['neu-t2v']).toBeUndefined()
    expect(studioTextToVideo()).not.toContain('neu-t2v')
  })

  it('bleibt draussen, wo der Server es nicht ganz beschreibt', () => {
    const ohne = (feld: keyof LiveStudioEntry) => {
      const e = neu(`ohne-${feld}`)
      delete e[feld]
      return e
    }
    expect(registerLiveStudioModels([
      ohne('studio'), ohne('api_schema'), ohne('pricing'), ohne('label'), ohne('kind'), ohne('quote_required'),
    ])).toEqual([])
  })

  it('bleibt draussen bei einer Eingabe, die die App nicht schicken kann', () => {
    const e = neu('tiefe-t2v', { studio: { inputs: { depth: 'depth_path' }, defaults: {} } })
    expect(KNOWN_INPUT_PARAMS.has('depth_path')).toBe(false)
    expect(registerLiveStudioModels([e])).toEqual([])
    // Ein Feld, das das Schema nicht hat, ebenso.
    expect(registerLiveStudioModels([neu('feld-t2v', { studio: { inputs: { bild: 'source_path' }, defaults: {} } })])).toEqual([])
  })

  it('bleibt draussen bei einer Preisart, die die Regeln nicht kennen, oder bei Startwerten, die das Schema ablehnt', () => {
    expect(registerLiveStudioModels([neu('preis-t2v', { pricing: { mode: 'per-frame', rates: { default: 1 } } })])).toEqual([])
    expect(registerLiveStudioModels([neu('preis2-t2v', { pricing: { mode: 'flat', rates: { default: -1 } } })])).toEqual([])
    const vorbild = STUDIO_MODELS['wan-3.0-t2v']
    const falsch = neu('start-t2v', { studio: { inputs: {}, defaults: { ...vorbild.defaults, resolution: '9k' } } })
    expect(registerLiveStudioModels([falsch])).toEqual([])
    expect(STUDIO_MODELS['start-t2v']).toBeUndefined()
  })

  it('ein zurueckgezogenes Modell steht nicht im Waehler, sein Preis bleibt lesbar', () => {
    // nucleus-image ist zurueckgezogen (retired-models.ts) und bekannt: es
    // bekommt nur den Preis. Ein unbekanntes kommt nie in STUDIO_MODELS, wenn
    // es zurueckgezogen ist; das deckt der Pfad ueber isRetiredMediaModel ab.
    expect(STUDIO_MODELS['nucleus-image']).toBeUndefined()
    expect(STUDIO_MODELS_WITH_RETIRED['nucleus-image']).toBeDefined()
  })
})

describe('ein Modell, das die App kennt', () => {
  it('nimmt den Preis des Katalogs und gibt ihn mit der naechsten Antwort wieder ab', () => {
    const vorher = studioBaseCredits('wan-3.0-t2v')
    const preis = { ...STUDIO_MODELS['wan-3.0-t2v'].price, rates: Object.fromEntries(Object.entries(STUDIO_MODELS['wan-3.0-t2v'].price.rates).map(([k, v]) => [k, v * 2])) }
    expect(registerLiveStudioModels([{ id: 'wan-3.0-t2v', quote_required: true, pricing: preis }])).toEqual([])
    expect(studioBaseCredits('wan-3.0-t2v')).toBe(vorher * 2)
    registerLiveStudioModels([])
    expect(studioBaseCredits('wan-3.0-t2v')).toBe(vorher)
  })

  it('behaelt seine Felder: die Steuerelemente der App sind fuer sie gebaut', () => {
    const fremd = { properties: { prompt: { type: 'string' } } }
    registerLiveStudioModels([{ id: 'wan-3.0-t2v', quote_required: true, pricing: STUDIO_MODELS['wan-3.0-t2v'].price, api_schema: fremd }])
    expect(Object.keys(studioSchema('wan-3.0-t2v').properties ?? {}).length).toBeGreaterThan(1)
  })

  it('ein unbrauchbarer Preis aendert nichts', () => {
    const vorher = studioBaseCredits('wan-3.0-t2v')
    registerLiveStudioModels([{ id: 'wan-3.0-t2v', quote_required: true, pricing: { mode: 'flat', rates: {} } }])
    expect(studioBaseCredits('wan-3.0-t2v')).toBe(vorher)
  })
})

describe('A78: Kling Motion Control verlangt Worte (Web 27.11.2026)', () => {
  it('Motion zeigt das Promptfeld in der Cloud nur auf einem Modell, das Worte verlangt', () => {
    expect(intentTakesPrompt('motion', false, 'image', 'kling-v3-pro-motion-control')).toBe(true)
    expect(intentTakesPrompt('motion', false, 'image', 'scail-2')).toBe(false)
    expect(intentTakesPrompt('motion')).toBe(false)
  })
})
