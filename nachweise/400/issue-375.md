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

## Extend (Kommentar im selben Issue)
Eigener PR, baut auf #425 auf. Der Melder schreibt, dass auch Extend bei 720p in 480p herauskommt. Das stimmt.

**Gemessen** wie oben, mit Wan 2.2 A14B I2V. Clip 320×180 px, eingestellt: 720p, 49 Frames, 22 FPS. v3.1.9 und `kandidat/319` (60adbc840) schicken dasselbe ab:

| Einstellung | Abgeschickt | Wirkung |
|---|---|---|
| 1280×720 | neues Stück 1280×720 | nur das neue Stück wird so gerechnet |
| 49 Frames | 81 Bilder | keine, die Länge kommt aus „Add“ |
| 22 FPS | 22 | gilt für den ganzen Clip |

Danach hängt LU das neue Stück hinter den vorhandenen Clip. ComfyUI bringt dabei alles auf die Größe des ersten Teils, also des Clips (`batch_images`, gelesen in 0.46.0 und in 0.49.3, der Fassung des Melders). 720p kostet also Zeit und Speicher, die fertige Datei bleibt so groß wie der Clip.

**Änderung:**
- Über dem Prompt steht statt „Frames“: „The result keeps your clip's size, 320×180 px. Length is in Advanced settings.“
- In „Advanced settings“ ist „Frames“ weg. Unter Width und Height steht: „The result keeps your clip's size, 320×180 px. Width and Height set what the new part is made at.“
- Die Größenregler bleiben. Sie wirken auf das neue Stück, und wer einen Hochkantclip verlängert, muss die Größe dafür drehen.
- Was gerechnet wird, ist unverändert. Cloud, Mac und Modelle, die nur ein einzelnes neues Stück machen (zum Beispiel SVD), sind unberührt.

Vorher und nachher, dunkel und hell. Auf den Vorher-Bildern stehen 22 FPS, auf den Nachher-Bildern 16, daher die andere Zahl bei „Add“:
![Extend](issue-375-extend.png)

**Tests:**
- `local-extend-says-its-size-375.test.tsx` (neu): v3.1.9 und Kandidat je 2 von 6 rot, mit Fix 6 von 6 grün. Die anderen vier sind Gegenproben (SVD, Bild ohne Clip, Video-Tab, Cloud und Mac).
- `e2e/long-video-scenes.spec.ts`, neuer Fall „#375“: v3.1.9 und Kandidat rot, mit Fix grün. Er prüft die Zeilen und den abgeschickten Graphen. Die Datei und `scene-to-video.spec.ts` zusammen: 15 von 15 grün.
- vitest für `src/components`, `src/stores`, `src/hooks`, `src/api`: 14735 bestanden, 50 übersprungen, 0 Fehler. Ohne `build-llama-script.test.ts`, das auf dem Mac gerade hängt. Dazu 103 Testdateien aus `src/lib` und `src/mobile`, die Oberflächen lesen: 1349 bestanden.
- `tsc -b` und eslint der geänderten Dateien: grün.

**Beim Prüfen aufgefallen, nicht geändert** (aus Graph und Code, nicht an fertigen Videos):
- Der FPS-Regler bestimmt bei Extend das Tempo des ganzen Clips. Ein Clip mit 24 FPS läuft nach einem Extend mit 16 FPS langsamer.
- Bei Wan geht der Ton des Clips beim Verlängern nicht mit in die Datei.
- Extend startet immer im Querformat. Bei einem Hochkantclip wird das neue Stück deshalb beschnitten, wenn man die Größe nicht selbst dreht.
- Die Zeitschätzung zählt bei Extend einen Abschnitt zu viel.

## Ausbau (nicht gebaut, Davids Entscheidung)
720p mit VACE 14B ist mittlerer Aufwand, weil Größe, Speicherbedarf und Zeit auf echten Karten gemessen werden müssen. Abschnitte über das ganze Video sind großer Aufwand, weil jedes Stück am Ende des vorigen weiterlaufen muss, ohne dass Kamera, Farben oder Tiefe springen.

## Aufgaben für Windows- und Beweis-Session
Braucht: Windows, ComfyUI, `comfyui_controlnet_aux`, ein Wan 2.1 VACE (1.3B reicht) und einen Clip von 6 bis 10 s in 16:9.
1. v3.1.9: Tab Video, 720p und 22 FPS einstellen, dann Tab Scene, „Advanced settings“. Erwartet: die Regler sind da.
2. v4.0.0: gleicher Weg. Erwartet: keine Größe, keine Frames, kein FPS, keine LoRAs, kein Workflow. Die Zeile nennt 832×480, bis 16 fps und 5,1 s.
3. Create. Danach die Datei mit `ffprobe` prüfen: 832×480, 16 fps, etwa 5,1 s.
4. Dasselbe mit einem Hochkantclip: 480×832.
5. Tab Video öffnen: alle Regler sind wieder da.
6. v4.0.0, Tab Extend (braucht ein Wan I2V, Wan 2.2 5B oder LTX 2.5): einen 832×480-Clip wählen, 720p anklicken. Erwartet: die Zeile nennt 832×480, „Frames“ fehlt.
7. Create. Mit `ffprobe` prüfen: 832×480, und länger als vorher um etwa den Wert bei „Add“. Im ComfyUI-Graphen steht das neue Stück mit 1280×720.
8. Den Ton und das Tempo des alten Teils ansehen, siehe „Beim Prüfen aufgefallen“.

## Restzweifel
- Kein echter Lauf mit ComfyUI. Die Zahlen kommen aus dem abgeschickten Graphen, nicht aus einem fertigen Video.
- Sehr altes ComfyUI ohne VideoHelperSuite und ohne die neueren Videoknoten behält die Bildrate des Clips. Dort kann mehr als 16 fps herauskommen, und das Ergebnis ist kürzer.
- Der Melder wollte lieber 720p. Der Fix macht die Oberfläche ehrlich, er erfüllt diesen Wunsch nicht.
- Dass eine LoRA bei Scene nicht wirkt, wusste der Melder wohl nicht: er nennt eine in seinem Aufbau.

## Antwortentwurf #375
> thank you for looking so closely, you are right about both. on your own computer scene makes a short clip in 480p, and the settings for size, length and fps did nothing there. loras did nothing there either. in 4.0.0 they are gone from scene and the app tells you what will come out before you start.
>
> extend adds the new part to the clip you picked, so the result keeps the size of that clip. 720p only changed how the new part is made. the app now says that and shows the size you will get. if you want a longer clip in 720p, start from a clip that is already 720p and pick 720p for the new part too.
>
> scene in 720p and over the whole video is not in yet, i noted it as a wish.
