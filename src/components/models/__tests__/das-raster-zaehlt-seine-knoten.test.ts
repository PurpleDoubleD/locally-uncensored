/**
 * D-S26 · „Keine Virtualisierung: 53 Karten = 1610 DOM-Knoten, 300 Modelle ≈ 9000."
 *
 * Der Befund steht in §4 „Models" des Design-Audits und nennt
 * `DiscoverModels.tsx:899` / `:917` — die beiden Raster, die jede Gruppe
 * ausgeben. Die vorgeschlagene Abhilfe ist dieselbe wie bei RP-1/T-11 im
 * Transkript, und dort wurde sie umgesetzt: `content-visibility: auto`.
 *
 * DIESE DATEI IST DIE MESSUNG, NICHT DIE UMSETZUNG — und die Messung sagt,
 * dass dasselbe Mittel hier NICHT traegt. Was gemessen wurde:
 *
 * ── 1. Knoten, hier im Test, aus dem echten Katalog ──────────────────
 * `renderToStaticMarkup` ueber jede Gruppe beider Reiter. Ergebnis unten in
 * den Tests, und es reproduziert die Zahl des Audits: 53 Kacheln.
 *
 * ── 2. Layoutkosten, in der laufenden App ────────────────────────────
 * Chromium, Dev-Server auf :5273, Models-Reiter, 1600×900, dreispaltig.
 * Erzwungenes Style+Layout (`scroller.offsetHeight` nach Invalidierung),
 * Median aus 41 Messungen, davor 15 Aufwaermrunden:
 *
 *     53 Kacheln   (1304 Elementknoten, Seite gesamt 1595)   0,2 ms
 *    303 Kacheln   (Kacheln geklont, ≈ 7500 Knoten)          1,1 ms
 *
 * Mit `content-visibility: auto` + `contain-intrinsic-size: auto 125px` auf
 * jeder Kachel, gleiche Messung, gleiche Sitzung:
 *
 *     53 Kacheln   0,2 ms   (unveraendert)
 *    303 Kacheln   1,1 ms   (unveraendert)
 *
 * Und es kostet etwas: `scrollHeight` wuchs von 2187 auf 2637 px (53) bzw.
 * von 11367 auf 13842 px (303) — die geschaetzte Ersatzhoehe liegt rund 20 %
 * ueber der echten, der Rollbalken luege also, bis man an jeder Kachel
 * einmal vorbeigescrollt ist.
 *
 * ── Warum es im Transkript hilft und hier nicht ──────────────────────
 * Eine Nachrichtenblase ist ein gerendertes Markdown-Dokument — Codebloecke
 * mit Prism-Spans, KaTeX, Tabellen, oft hunderte Knoten mit teurem Layout.
 * Eine Modellkachel sind rund 25 Flexboxen. `content-visibility` spart das
 * Layout eines Teilbaums; wo der Teilbaum 25 Kaesten gross ist, gibt es
 * nichts zu sparen. Die 1,1 ms bei 303 Kacheln sind das ganze Budget.
 *
 * ── Was stattdessen hier steht ───────────────────────────────────────
 * Die Zahlen, und eine Schranke. Der Befund rechnet mit 300 Modellen; die
 * App kann heute gar nicht so viele zeigen (Katalog + gedeckelte
 * HF-Suche, siehe unten). Wenn der Katalog waechst, faellt dieser Test auf
 * und sagt: jetzt neu messen — statt dass jemand in zwei Jahren eine
 * Bibliothek einbaut, weil in einem Audit von 2026 eine Hochrechnung stand.
 *
 * ── Was hier NICHT gemessen ist ──────────────────────────────────────
 * Paint und Compositing (nur Style+Layout wurden erzwungen), das Mounten
 * der 300 Kacheln durch React, und Maschinen, die langsamer sind als diese.
 * Die Browsermessung stammt aus EINER Sitzung auf EINEM Geraet.
 *
 * Run: npx vitest run src/components/models/__tests__/das-raster-zaehlt-seine-knoten.test.ts
 */
import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ModelTile, groupModels } from '../ModelTiles'
import { getMainstreamTextModels, getUncensoredTextModels } from '../../../api/discover'
import type { DiscoverModel } from '../../../api/discover'

const SCREEN = readFileSync(resolve(__dirname, '../DiscoverModels.tsx'), 'utf8')
const DISCOVER = readFileSync(resolve(__dirname, '../../../api/discover.ts'), 'utf8')

/** Elementknoten eines Markups. Textknoten zaehlt der Audit mit; diese Zahl
 *  ist also die untere, nicht die groessere. */
const elements = (html: string) => html.match(/<[a-zA-Z]/g)?.length ?? 0

const renderGroup = (g: DiscoverModel[]) =>
  renderToStaticMarkup(createElement(ModelTile, {
    variants: g,
    vramGb: 12,
    isInstalled: () => false,
    dlState: () => null,
    onDownload: () => {},
    onInfo: () => {},
    onOpenUrl: () => {},
  }))

function messeReiter(models: DiscoverModel[]) {
  const groups = groupModels(models)
  const knoten = groups.reduce((sum, g) => sum + elements(renderGroup(g)), 0)
  return { kacheln: groups.length, knoten, proKachel: knoten / groups.length }
}

describe('D-S26 · was das Raster wirklich kostet', () => {
  it('der Katalog ergibt die Kacheln, die der Audit gezaehlt hat', () => {
    // 02.–03.09.2026, zwei Bewegungen, netto null:
    //   +1  GLM 5.3 744B (zwei Quants unter EINEM `group` = eine Kachel)
    //   -1  Hunyuan 3 295B entfernt (ebenfalls eine Kachel; `hy_v3` kennt der
    //       gepinnte llama.cpp nicht, siehe Kommentar an der Fundstelle in
    //       discover.ts)
    // Die Schranke ist beide Male aufgefallen und beide Male neu bewertet
    // worden statt nur nachgezogen. Sie steht wieder auf 53 — nicht, weil sie
    // dorthin zurueckgesetzt wurde, sondern weil der Katalog wieder so gross
    // ist.
    //
    // Traegt die Messung oben noch? Ja, und zwar ohne neuen Browserlauf: die
    // Kurve dort ist an ZWEI Punkten belegt (53 -> 0,2 ms · 303 -> 1,1 ms),
    // und 54 liegt am unteren. Ein Punkt mehr auf derselben Geraden aendert
    // die Schlussfolgerung nicht — und die lautete ohnehin, dass selbst 303
    // Kacheln das Budget nicht reissen. Neu zu messen waere bei einem Sprung
    // in die Hunderter noetig, nicht bei +1.
    //
    // Die beiden Zahlen sind ab jetzt verschieden. Dass sie vorher beide 53
    // waren, war Zufall: es sind zwei getrennte Listen (Mainstream und
    // Uncensored), und GLM 5.3 gibt es uncensored nur als Flash, das lokal
    // nicht laeuft (siehe api/__tests__/glm53-nur-was-laeuft.test.ts).
    //
    // 53 -> 56 am 02.09.2026, dritte Bewegung dieser Schranke. Drei neue
    // Gruppen in der Uncensored-Liste, nachdem der Inhaber gesagt hatte „such mehr
    // nach uncensored, irgendwas muss es geben": Qwen 3.8 27B Heretic RVN
    // (1,2 Mio Downloads), Gemma 4 12B Heretic (302K) und Qwen3-VL 8B
    // Abliterated (650K). Alle drei standen unter den zehn meistgeladenen
    // unzensierten GGUF-Modellen und fehlten hier.
    //
    // Warum GRUPPEN und nicht 10 Kacheln fuer 10 Eintraege: das Raster zaehlt
    // Gruppen, nicht Dateien. Die zehn neuen Eintraege sind vier, drei und
    // drei Quants derselben drei Modelle.
    //
    // Traegt die Messung oben noch? Ja, aus demselben Grund wie bei 54: die
    // Kurve ist an zwei Punkten belegt (53 -> 0,2 ms · 303 -> 1,1 ms), und 56
    // liegt weiterhin am unteren Ende. Neu zu messen waere bei einem Sprung
    // in die Hunderter noetig.
    //
    // 53 -> 54 am 06.10.2026: Holo 3.1 9B, das Modell fuer Computer control,
    // ist als eigene Kachel dazugekommen.
    //
    // 54 -> 49 am 08.10.2026: Katalog aufgefrischt (der Inhaber: nur Modelle auf dem
    // Stand von heute). Die Bestaende von 2024/25 sind raus, 20 aktuelle
    // Gruppen dazu. Die Zahl sinkt, die Messung oben traegt also weiter.
    //
    // 49 -> 50 am 08.10.2026: Hermes 3 3B ist ein offizielles NousResearch-
    // Modell und steht jetzt hier neben Hermes 4.3 statt unter Unfiltered.
    //
    // 50 -> 54 am 30.10.2026 (N1): Liquid LFM3 als vier Gruppen, Text 1.7B,
    // VL 2B, Omni 2B und Audio 2B (je Ollama-Tag plus MLX-Build). Die Kurve
    // oben traegt weiter: 54 liegt am unteren Ende.
    // 54 -> 57 am selben Tag, nach E1 (llama.cpp b11960): LFM3 1.7B, VL 2B
    // und Omni 2B auch als GGUF-Gruppen fuer LU Engine und LM Studio.
    // 57 -> 58: LFM3 Audio 2B als GGUF, seit die LU Engine damit hoert und spricht.
    // 58 -> 59: Inkling 2 Mini ueber Ollama (3.1.3).
    // 59 -> 60: dieselbe Familie als GGUF, 23 Stufen auf einer Kachel.
    // 60 -> 61 am 07.12.2026 (3.1.6): Qwen 4 35B-A3B als GGUF, 22 Stufen auf
    // einer Kachel (api/qwen4-catalog.ts).
    // 61 -> 63 am 20.12.2026 (3.1.9): Muse Glimmer 1.5 30B als GGUF (15 Stufen
    // auf einer Kachel) und ueber Ollama.
    expect(messeReiter(getMainstreamTextModels()).kacheln).toBe(63)
    //
    // 56 -> 57 am 05.09.2026, vierte Bewegung. Der Inhaber: „orcarouter ist ein
    // muss." Die sechs Qwen-3.8-27B-Uncensored-Quants zeigen jetzt auf
    // bartowskis ungated Requant von OrcaRouters Abliteration (gleiche Gruppe,
    // keine neue Kachel), und dazu kommt OrcaRouters eigener Ollama-Tag, eine
    // Kachel fuer sich, weil Ollama-Zeilen keine Gruppe tragen.
    //
    // 57 -> 44 am 08.10.2026, dieselbe Auffrischung: die veralteten
    // Abliterationen sind raus, 14 aktuelle Gruppen dazu.
    //
    // 44 -> 43 am 08.10.2026: Hermes 3 3B ist nach Mainstream gezogen.
    // 43 -> 44 am 07.12.2026 (3.1.6): Qwen 4 35B-A3B Uncensored, 22 Stufen
    // auf einer Kachel.
    expect(messeReiter(getUncensoredTextModels()).kacheln).toBe(44)
  })

  it('eine Kachel ist rund 28 Elementknoten gross, nicht 300', () => {
    const m = messeReiter(getMainstreamTextModels())
    expect(m.proKachel).toBeGreaterThan(20)
    // 35 -> 40 am 09.10.2026, Zusammenfuehrung fuer 3.0.6: gemessen 35,42.
    // Zwei Dinge trafen sich. Der aufgefrischte Katalog hat mehr Modelle mit
    // Bildeingang, und seit dem Bildteil traegt jedes davon die Marke
    // „Vision", also ein Zeichen mehr in der Kachel. Die Aussage des Tests
    // ist die Groessenordnung (rund 30, nicht 300), und die steht.
    expect(m.proKachel).toBeLessThan(40)
  })

  it('ein Reiter kostet rund 1500 Elementknoten — die Zahl des Audits', () => {
    // Audit: „53 Karten = 1610 DOM-Knoten". Hier gezaehlt sind nur Elemente;
    // im Browser waren es 1304 im Raster und 1595 auf der ganzen Seite.
    for (const models of [getMainstreamTextModels(), getUncensoredTextModels()]) {
      const { knoten } = messeReiter(models)
      expect(knoten).toBeGreaterThan(1000)
      // 2000 -> 2200 am 30.10.2026 (N1): der Mainstream-Reiter zaehlt mit den
      // vier LFM3-Kacheln 2009 Elemente. Die Browsermessung oben hat 303
      // Kacheln (rund 7500 Knoten) bei 1,1 ms gezeigt; die Grenze sagt nur
      // "Groessenordnung des Audits", und die steht.
      // 2200 -> 2300 am 21.11.2026: die GGUF-Kachel von Inkling 2 Mini, gemessen 2225.
      // 2300 -> 2400 am 20.12.2026: zwei Kacheln fuer Muse Glimmer 1.5, gemessen 2354.
      expect(knoten).toBeLessThan(2400)
    }
  })

  it('die Obergrenze des Screens ist gedeckelt: Katalog + 20 HF-Treffer', () => {
    // Die „300 Modelle" des Befundes sind eine Hochrechnung. Was heute
    // gleichzeitig im DOM stehen kann, ist Katalog plus HuggingFace-Suche,
    // und die Suche fragt mit `limit=20`.
    expect(DISCOVER).toMatch(/huggingface\.co\/api\/models\?[^`'"]*limit=20/)
    const groesster = Math.max(
      messeReiter(getMainstreamTextModels()).kacheln,
      messeReiter(getUncensoredTextModels()).kacheln,
    )
    expect(groesster + 20).toBeLessThan(150)
  })

  it('SCHRANKE: waechst der Katalog ueber das Gemessene hinaus, neu messen', () => {
    // Kein Grenzwert aus dem Gefuehl: 150 Kacheln sind rund das Dreifache
    // des Standes, bei dem 0,2 ms gemessen wurden, und liegen unter den
    // 303 Kacheln, bei denen 1,1 ms gemessen wurden. Wer diese Zeile rot
    // sieht, hat einen Katalog in einer Groesse, fuer die es hier keine
    // Messung gibt — also messen, nicht raten. Die Anleitung dafuer steht
    // im Kopf dieser Datei.
    for (const models of [getMainstreamTextModels(), getUncensoredTextModels()]) {
      expect(groupModels(models).length).toBeLessThan(150)
    }
  })
})

describe('D-S26 · die Entscheidung steht im Code, nicht nur im Bericht', () => {
  it('keine Virtualisierungsbibliothek, kein Slice, kein Fenster', () => {
    expect(SCREEN).not.toMatch(/react-window|react-virtuoso|virtua|@tanstack\/react-virtual/)
    expect(SCREEN).not.toMatch(/gridGroups\.slice\(/)
  })

  it('auch kein content-visibility — gemessen, nicht vergessen', () => {
    // Der Unterschied zu MessageList (T-11) ist Absicht und steht dort wie
    // hier begruendet. Wer es hier doch einbaut, muss diesen Test anfassen
    // und stolpert dabei ueber die Zahlen im Kopf dieser Datei.
    expect(SCREEN).not.toContain('contentVisibility')
    expect(SCREEN).not.toContain('containIntrinsicSize')
  })

  it('die Begruendung samt Messwerten steht am Raster', () => {
    const grid = SCREEN.slice(SCREEN.indexOf('D-S26'), SCREEN.indexOf('D-S26') + 1800)
    expect(grid).toContain('content-visibility')
    expect(grid).toMatch(/1304|1595/)   // die im Browser gezaehlten Knoten
    expect(grid).toMatch(/1,1 ms|1.1 ms/)
  })
})
