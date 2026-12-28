# Issue #375: Scene übergeht Auflösung, Länge und FPS

## Ursache
Scene rechnet auf dem eigenen Rechner immer mit Wan 2.1 VACE in 480p, höchstens 16 fps und höchstens 5 s (`src/lib/render/scene.ts`, `src/hooks/useCreate.ts`). „Advanced settings“ zeigte trotzdem die allgemeinen Videoregler. Der Lauf las keinen davon. Das ist seit 3.1.3 so.

## Änderung (nur der Mindestfix)
Bei lokalem Scene sind in „Advanced settings“ jetzt weg, weil sie nichts bewirken:
- Width, Height, 480p/720p und Seitenverhältnisse
- Frames, FPS, Length, „Made as“ mit Sections und die Zeitschätzung
- LoRA stack: der Scene-Graph lädt keine LoRA
- „Workflow“: Scene nimmt immer den eigenen Graphen von LU

An ihrer Stelle steht eine Zeile, zum Beispiel: „On your PC this scene comes out at 832×480 px, up to 16 fps and 4.8 s long.“ Größe und Länge kommen aus denselben Funktionen, die auch der Lauf benutzt.

Außerdem nennt die Galerie bei Scene keine LoRA mehr, die gar nicht geladen wurde. Was gerechnet wird, ist unverändert. Steps, Guidance, Seed, Sampler, Scheduler und Negative wirken und bleiben. Cloud und die anderen Tabs sind unberührt.

## Nachgestellt (27.12.2026)
Oberfläche im unsichtbaren Browser, ComfyUI nachgebildet. Eingestellt: 1280×720, 22 FPS, 15 s in Sections.

| | v3.1.9 | `kandidat/319` (60adbc840) | mit Fix |
|---|---|---|---|
| Einstellungen zeigen | 1280×720, 22 FPS | 1280×720, 22 FPS | 832×480, bis 16 fps, 4,8 s |
| Abgeschickt | 832×480, 16 fps, 77 Bilder | 832×480, 16 fps, 77 Bilder | 832×480, 16 fps, 77 Bilder |

Testclip: 5,0 s, 16:9. Vorher und nachher, dunkel und hell:
![Einstellungen](issue-375.png)

## Tests
- `local-scene-hides-dead-settings-375.test.tsx` (neu): v3.1.9 2 von 3 rot, mit Fix 3 von 3 grün. Der dritte Fall ist die Gegenprobe, dass der Video-Tab alle Regler behält.
- `e2e/scene-to-video.spec.ts`, neuer Fall „#375“: v3.1.9 rot, mit Fix grün. Er prüft Zeile, fehlende Regler, abgeschickten Graphen und Galerie. Ohne die Änderung in `useCreate.ts` ist er wegen der falschen LoRA rot. Die ganze Datei: 9 von 9 grün.
- Ganze vitest-Reihe: 29552 bestanden, 127 übersprungen, 0 Fehler.
- `tsc -b` und eslint der geänderten Dateien: grün.

## Offen: Extend (Kommentar im selben Issue)
Der Melder schreibt, dass auch Extend bei 720p in 480p herauskommt. **Das ist hier nicht behoben**, deshalb steht im PR „Refs“ und nicht „Fixes“.

Nur im Code gelesen, nicht gemessen: Extend rechnet das neue Stück und hängt es an den vorhandenen Clip (`addStitch` in `src/api/video-continue.ts`). ComfyUI (0.46.0, `batch_images`) bringt dabei alle Bilder auf die Größe des ersten, also des vorhandenen Clips. Der Größenregler ändert die Ausgabegröße deshalb nicht. Dasselbe Vorgehen wie hier wäre ein kleiner Folgeauftrag.

## Ausbau (nicht gebaut, Davids Entscheidung)
720p mit VACE 14B ist mittlerer Aufwand, weil Größe, Speicherbedarf und Zeit auf echten Karten gemessen werden müssen. Abschnitte über das ganze Video sind großer Aufwand, weil jedes Stück am Ende des vorigen weiterlaufen muss, ohne dass Kamera, Farben oder Tiefe springen.

## Aufgaben für Windows- und Beweis-Session
Braucht: Windows, ComfyUI, `comfyui_controlnet_aux`, ein Wan 2.1 VACE (1.3B reicht) und einen Clip von 6 bis 10 s in 16:9.
1. v3.1.9: Tab Video, 720p und 22 FPS einstellen, dann Tab Scene, „Advanced settings“. Erwartet: die Regler sind da.
2. v4.0.0: gleicher Weg. Erwartet: keine Größe, keine Frames, kein FPS, keine LoRAs, kein Workflow. Die Zeile nennt 832×480, bis 16 fps und 5,1 s.
3. Create. Danach die Datei mit `ffprobe` prüfen: 832×480, 16 fps, etwa 5,1 s.
4. Dasselbe mit einem Hochkantclip: 480×832.
5. Tab Video öffnen: alle Regler sind wieder da.
6. Extend mit einem 480p-Clip und 720p: Ausgabegröße mit `ffprobe` messen, damit der Kommentar geklärt ist.

## Restzweifel
- Kein echter Lauf mit ComfyUI. Die Zahlen kommen aus dem abgeschickten Graphen, nicht aus einem fertigen Video.
- Sehr altes ComfyUI ohne VideoHelperSuite und ohne die neueren Videoknoten behält die Bildrate des Clips. Dort kann mehr als 16 fps herauskommen, und das Ergebnis ist kürzer.
- Der Melder wollte lieber 720p. Der Fix macht die Oberfläche ehrlich, er erfüllt diesen Wunsch nicht.
- Dass eine LoRA bei Scene nicht wirkt, wusste der Melder wohl nicht: er nennt eine in seinem Aufbau.

## Antwortentwurf #375
> thank you for looking so closely, you are right. on your own computer scene makes a short clip in 480p, and the settings for size, length and fps did nothing there. loras did nothing there either. in 4.0.0 they are gone from scene and the app tells you what will come out before you start. scene in 720p and over the whole video is not in yet, i noted it as a wish. extend is a separate problem and i am still looking at that one.
