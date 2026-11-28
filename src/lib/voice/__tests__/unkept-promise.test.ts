import { describe, expect, it } from 'vitest'
import { announcesAction, unkeptPromise, unkeptPromiseHint } from '../unkept-promise'
import type { VoiceLine, VoiceToolLine } from '../session-state'

const user = (id: number, text: string): VoiceLine => ({ id, role: 'user', text, final: true })
const said = (id: number, text: string): VoiceLine => ({ id, role: 'assistant', text, final: true })
const tool = (after: number): VoiceToolLine => ({ id: `t${after}`, name: 'web_search', status: 'completed', args: {}, after })

describe('announcesAction', () => {
  it('hears the announcements Qwen3.5-9B ended its turn with (27.11.2026)', () => {
    for (const text of [
      'Ich suche das Wetter für morgen in Berlin online.',
      'Ich öffne jetzt die erste Seite für die Details.',
      'Ich werde den Inhalt der Dateien im Arbeitsordner auflisten.',
      'Ich lese sie jetzt vor.',
      'Ich schaue in den Arbeitsordner, um zu sehen, welche Textdateien dort sind.',
      'Zuerst liste ich die Dateien auf. Ich lese dann die richtige.',
      "I'll look that up for you.",
      'Let me check the folder.',
    ]) expect(announcesAction(text), text).toBe(true)
  })

  it('lets answers and questions pass', () => {
    for (const text of [
      'Morgen sind in Berlin vierzehn Grad, ab drei Uhr regnet es.',
      'In deiner Einkaufsliste stehen Milch, Brot und Kaffee.',
      'Welche Datei meinst du?',
      'Zwei plus zwei ist vier.',
      'It is half past two.',
    ]) expect(announcesAction(text), text).toBe(false)
  })
})

describe('unkeptPromise', () => {
  it('is an announcement with no tool since the user spoke', () => {
    expect(unkeptPromise([user(1, 'Such das Wetter'), said(2, 'Ich suche das Wetter für morgen.')], [])).toBe(true)
  })

  it('is not when a tool of this turn ran', () => {
    expect(unkeptPromise([user(1, 'Such das Wetter'), said(2, 'Ich suche das Wetter für morgen.')], [tool(1)])).toBe(false)
    expect(unkeptPromise([user(1, 'Such das Wetter'), said(2, 'Ich suche das Wetter für morgen.')], [tool(2)])).toBe(false)
  })

  it('a tool of an earlier turn does not count for this one', () => {
    const lines = [user(1, 'Lies die Datei'), said(2, 'Da steht Milch.'), user(3, 'Und such das Wetter'), said(4, 'Ich suche das Wetter.')]
    expect(unkeptPromise(lines, [tool(1)])).toBe(true)
  })

  it('looks at the last thing said, and needs a user line at all', () => {
    expect(unkeptPromise([user(1, 'x'), said(2, 'Ich suche das.'), said(3, 'Morgen sind es vierzehn Grad.')], [])).toBe(false)
    expect(unkeptPromise([said(1, 'Ich suche das.')], [])).toBe(false)
    expect(unkeptPromise([user(1, 'Hallo')], [])).toBe(false)
  })
})

describe('unkeptPromiseHint', () => {
  it('names Thinking only while it is off, and never decides it', () => {
    expect(unkeptPromiseHint(false)).toBe('Nothing was run. Voice only said what it would do. Ask again, or switch on Thinking for tasks in several steps.')
    expect(unkeptPromiseHint(true)).toBe('Nothing was run. Voice only said what it would do. Ask again.')
  })
})
