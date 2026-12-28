# Nachweis zu Issue #436: Hintergrund entfernen ohne ComfyUI-RMBG

Stand: 28.12.2026, Zweig `fix-400-issue-436`, Basis `kandidat/319` (60adbc840).

- Der Befund stimmt, der Rückfall ist gebaut. Mit ComfyUI-RMBG bleibt alles wie bisher.
- **Ein echter Lauf mit ComfyUI fehlt.** Deshalb steht im PR „Refs“ und nicht „Fixes“.

## Befund

| Aussage des Melders | Geprüft |
|---|---|
| Ohne ComfyUI-RMBG bricht LU ab | stimmt, `dynamic-workflow.ts`, Zweig `removebg` |
| ComfyUI hat eigene Freistell-Bausteine, LU nutzt sie schon für 3D | stimmt, gelesen in 0.46.0 (die Fassung, die LU einrichtet) und 0.50.0 (die des Melders) |
| RMBG stuft protobuf zurück | stimmt: `requirements.txt` am gepinnten Stand 58f1947a verlangt `protobuf<6.0.0`. Die höchste Fassung darunter ist laut PyPI 5.29.6. Nichts installiert |
| Sein Graph LoadImage → Loader → RemoveBackground → SaveImage | reicht so nicht, RemoveBackground liefert nur eine Maske. In seinem PR #437 hat er das selbst ergänzt |

Die Maske ist 1 auf dem Motiv. Der Baustein, der sie ins Bild setzt (`JoinImageWithAlpha`), schreibt 1 minus Maske. Ohne `InvertMask` dazwischen wäre das Motiv weg und der Hintergrund bliebe stehen. LU dreht die Maske deshalb vorher um.

Aus dem Issue wurde kein Code übernommen, aus PR #366 desselben Melders auch nicht.

## Änderung

- **RMBG da:** derselbe Graph wie bisher.
- **RMBG fehlt, Bausteine und `birefnet.safetensors` da:** LoadImage → LoadBackgroundRemovalModel → RemoveBackground → InvertMask → JoinImageWithAlpha → SaveImage. Wer 3D schon eingerichtet hat, muss nichts mehr laden.
- **RMBG fehlt, Datei fehlt:** Der vorhandene Knopf „Download & install“ lädt nur die BiRefNet-Datei (444 MB, fester Stand, Prüfsumme, derselbe Eintrag wie bei 3D). Kein Node-Paket, kein pip.
- **ComfyUI ohne eigene Bausteine:** installiert wie bisher ComfyUI-RMBG.

Die Auswahl steht an einer Stelle (`src/lib/cutout-way.ts`). Karte, Lauf und Handy fragen dieselbe. Unter dem Ergebnis steht „BiRefNet“, während des Laufs „Removing the background...“. Kein neues Bedienelement, keine Einstellung, keine Abhängigkeit.

Neuer Text der Karte: „The AI cutout runs fully locally. This downloads the cutout model, 444 MB. An older ComfyUI gets a node pack instead, and its 885 MB model comes with your first cutout.“

**Folge für neue Nutzer:** ComfyUI 0.46.0 hat die Bausteine. Bei einer neuen Einrichtung nimmt LU also künftig BiRefNet und nicht mehr RMBG-2.0.

## Tests

Vitest startet auf dem Mac gerade nicht (siehe unten). Die Testdateien liefen deshalb mit einem kleinen eigenen Starter in reinem JavaScript, der nicht im Repo liegt.

| Was | Kandidat | mit Fix |
|---|---|---|
| `cutout-on-core-nodes-436.test.ts` (neu), beide Wege, Maske richtig herum | 4 von 6 rot | 6 von 6 grün |
| `cutout-setup-without-the-pack-436.test.tsx` (neu), Einrichtung | 2 von 3 rot | 3 von 3 grün |

- Die übrigen Fälle sind Gegenproben: mit RMBG, und mit altem ComfyUI.
- 280 vorhandene Testdateien berühren den geänderten Code. 231 sind grün (2718 Tests). Die anderen 49 kann der kleine Starter nicht ausführen; sie scheitern auf dem unveränderten Kandidaten genauso und sagen nichts aus.
- Für den Kandidaten wurde im ersten neuen Test eine Einbindung ersetzt, die es dort nicht gibt.
- `cutout-stage.test.tsx` und `wrapper-node-names.test.ts` sind angepasst: neuer Kartentext, zwei neue Bausteine.
- `tsc -b` und eslint der geänderten Dateien: grün.

## Was nicht lief

`syspolicyd` lässt auf dem Mac keine neu geladenen Programmteile zu. Nicht gelaufen sind deshalb:

1. Vitest selbst, also auch die ganze Reihe und die 49 Dateien oben
2. Browsertest und Bildschirmfoto der Karte (der Vite-Server startet nicht)
3. ein echter Lauf mit ComfyUI. Auf dem Mac liegen weder ComfyUI noch das Modell, geladen wurde nichts
4. ein Bau der App

Rust ist nicht geändert.

## Fremder PR #437 (für David)

Der Melder hat am 28.12. einen eigenen PR gegen `master` geöffnet: 4 Dateien, +155/−6, ein Commit (96ed54f25). Ganz gelesen auf GitHub, nichts ausgecheckt, nichts ausgeführt, nichts übernommen. Der Fix hier war vorher fertig und gepusht.

**Was er macht:** Fehlt RMBG und liegt schon ein Freistell-Modell in ComfyUI, baut LU denselben Graphen aus sechs Bausteinen wie hier, mit umgedrehter Maske. Die Einrichtungskarte erscheint dann nicht mehr.

**Auffälliges:** nichts. Keine Netzaufrufe, keine neuen Pakete, keine Shell, kein Rust, keine Workflows oder Skripte. Alle vier Dateien gehören zum Thema. Laut Commit hat Claude mitgeschrieben.

| | #437 | dieser PR |
|---|---|---|
| Modell liegt schon in ComfyUI | läuft ohne RMBG | läuft ohne RMBG |
| Modell fehlt | Karte installiert weiter RMBG, also auch die Zurückstufung von protobuf | Karte lädt nur die Modelldatei |
| Freistellen vom Handy aus | meldet weiter, dass RMBG fehlt | geht |
| Andere Datei im Modellordner | nimmt die erste aus der Liste, auch wenn ComfyUI sie nicht laden kann | nimmt nur `birefnet.safetensors` |
| Text beim Lauf, Modell unter dem Bild | fehlt | da |
| Basis | `master` | `kandidat/319` |

Dazu ein kleiner Fehler in #437: Nach einem Modell-Paket, das ein Node-Paket mitbringt, prüft LU die Bausteine ohne die Dateiliste (`installModelBundle` ruft `capsFromNodes(names)` weiter ohne sie auf). Die RMBG-Karte kann dann wieder erscheinen, bis die Listen neu gelesen werden.

**Sein echter Lauf:** ComfyUI 0.50.0, Linux, RX 7900 XTX, RMBG ausgeblendet, 3 s. Der Anteil durchsichtiger und deckender Pixel sei gleich wie bei RMBG-2.0 (83 % und 14 %). Der Graph ist derselbe wie hier. Das spricht für diesen Fix, ist aber seine Angabe und kein eigener Nachweis. Wie die Kanten aussehen, sagt sie nicht.

**Übernehmbar?** Sicher ja, vollständig nein. Der Code ist sauber, löst aber gerade den Fall nicht, um den es im Issue geht: jemand ohne Modell bekommt weiter das Zusatzpaket. Mit „Fixes #436“ würde ein Merge das Issue trotzdem schließen. Beide PRs ändern dieselben Stellen, deshalb nur einen nehmen.

Vorschlag: diesen PR nehmen, #437 mit Dank schließen und den Melder im Changelog nennen. Die Entscheidung liegt bei David.

## Aufgaben für die Windows- und Beweis-Session

1. `npx vitest run` ganz, einmal nach einem Neustart des Macs.
2. ComfyUI 0.46.0 ohne ComfyUI-RMBG, `models/background_removal` leer. Create, Cutout: Die Karte nennt 444 MB. Knopf drücken. Erwartet: nur die BiRefNet-Datei wird geladen, `custom_nodes` und `pip freeze` sind unverändert.
3. Ein Foto freistellen. Erwartet: Das Motiv steht, der Hintergrund ist durchsichtig, unter dem Bild steht BiRefNet.
4. Dasselbe Foto mit ComfyUI-RMBG. Beide Bilder an Haaren und feinen Kanten vergleichen.
5. ComfyUI-RMBG wieder entfernen, neu starten: Cutout geht ohne neue Einrichtung.
6. Auf dem Handy ein Bild auf dem Computer freistellen, ohne ComfyUI-RMBG.

Danach ist das Issue schließbar.

## Restzweifel

- **Qualität:** nicht verglichen. Beide Modelle haben denselben Aufbau und rechnen mit 1024 Pixeln, sind aber anders trainiert. An Haaren oder Glas können sie sich unterscheiden.
- LU nimmt nur die Datei `birefnet.safetensors`. Andere BiRefNet-Dateien im selben Ordner bleiben unbeachtet, weil ComfyUI manche davon ablehnt.

## Antwortentwurf für das Issue (nicht gesendet)

> thanks for the detailed report, you were right. in 4.0.0 remove background also works without the extra pack. lu then uses what comfyui already has and only downloads one model file, 444 mb. if you set up local 3d before, that file is already there. your python packages stay as they are.
>
> if you have the pack installed, lu keeps using it like before. thanks for your pull request and for the test on your card too. could you tell me how the edges look on hair and fine details compared to the pack?
