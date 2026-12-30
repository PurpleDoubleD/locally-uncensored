# GH #453: Motion mit Wan 2.2 Animate, Figur und Person verschieden groß

Stand 30.12.2026, Zweig `fix-400-motion-autosize-453`, baut auf PR 454 auf.
Kein Lauf auf einer Grafikkarte, siehe letzter Abschnitt.

## Ursache
Animate zeichnet die Figur über das Skelett des Bewegungsvideos, so wie es ist.
LU gab Bild und Skelett unabgestimmt weiter. Laut Meldung bricht das Ergebnis,
sobald die Figur das Bild füllt und die Person im Video klein ist. Mit
verkleinerter und verschobener Figur war es beim Melder sauber.

## Was LU jetzt macht
1. Ein kurzer Messauftrag an ComfyUI: DWPose über das Video und über das
   Figurenbild. DWPreprocessor gibt die Körperpunkte als `openpose_json` aus.
   Kein neuer Node, kein neues Modell.
2. Der Messauftrag besteht aus denselben Knoten wie der spätere Lauf. ComfyUI
   behält Ergebnisse nach den Eingaben eines Knotens, das Skelett des Videos
   sollte also nicht zweimal gerechnet werden.
3. Größe: Rumpf, Oberschenkel, Unterschenkel und Kopf-Hals, nur was in beiden
   zu sehen ist, aus den ersten 16 Bildern mit Person. Arme zählen nicht.
   Lage: Kopf, Hals, Hüfte, Knie, Füße im ersten Bild mit Person.
4. Das Bild wird skaliert und verschoben, der Rand mit den Farben der
   Bildkante gefüllt. Das Original bleibt unverändert.
5. Der Kopf der Figur bleibt immer im Bild. Schneidet das Füllen des Formats
   der Person im Video den Kopf ab (Hochkant-Video, Querformat-Lauf), steht das
   Skelett ganz im Bild (`ResizeAndPadImage`, aus PR 454 schon Pflicht).
6. Passt es schon (8 % Größe, 4 % Lage), bleibt alles wie es ist. Ohne
   erkannten Körper oder bei einem Fehler läuft es mit dem Originalbild weiter
   und die Zeile unter dem Ergebnis sagt das.

Schalter: Create, Character, Motion, Zeile "Size", an ab Werk, bleibt
gespeichert. Nur bei Wan 2.2 Animate auf diesem Rechner. VACE, Cloud, Mac und
eigene Workflows sind unverändert.

## Geprüft
- vitest: 29.670 bestanden, 127 übersprungen, 0 rot. `tsc -b` und eslint sauber.
- Rechnung: Fall aus der Meldung (512x768, Lauf 480x832), alle 18 Punkte liegen
  auf 1,5 Pixel genau auf dem Skelett. Dazu größer, Brustbild, Arme hoch, zwei
  Personen, Gang zur Kamera, Hochkant-Video im Querformat, Kopf am Rand.
- Gebauter Workflow: Messauftrag ist Knoten für Knoten Teil des Laufs, im Lauf
  ändert sich nur das Bild (und bei Bedarf der eine Rand-Knoten).
- Oberfläche gegen ein nachgestelltes ComfyUI: Schalter, Messauftrag, Upload,
  Lauf, Zeile unter dem Ergebnis.
- `gh453-einpassung-beispiel.png`, `gh453-einpassung-querformat.png`: links das
  Bild, Mitte eingepasst, rechts mit Skelett. Gezeichnete Figuren, keine
  Modell-Ergebnisse. Schalter: `gh453-schalter-*.png`.

ComfyUI und comfyui_controlnet_aux wurden dafür nur gelesen (master/main vom
30.12.2026), nichts daraus ausgeführt.

## Erst auf echter Hardware zu sehen
1. Der Fall der Meldung mit Schalter aus und an, gleicher Seed (480x832, 17
   Bilder, Seed 42, 20 Schritte, cfg 5): aus kaputt, an sauber.
2. Ob ComfyUI das Skelett wirklich aus dem Speicher nimmt: im zweiten Auftrag
   darf in der Konsole nur ein DWPose-Durchgang (Gesicht) über das Video laufen.
3. Ob DWPose gezeichnete oder gemalte Figuren findet. Findet es keine, bleibt
   das Bild wie es ist.
4. Ob man bei unruhigem Hintergrund den gefüllten Rand im Video sieht.
5. Hochkant-Video bei 832x480: der Kopf muss drauf sein.

## Nicht eingebaut
Bei unruhigem Hintergrund wäre Freistellen der Figur und ein neuer Hintergrund
die schönere Füllung. Das braucht ein weiteres Modell und ist nur sinnvoll,
wenn Punkt 4 zeigt, dass der Rand stört.
