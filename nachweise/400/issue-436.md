# Nachweis zu Issue #436: Hintergrund entfernen ohne ComfyUI-RMBG

Stand: 28.12.2026, Zweig `fix-400-issue-436`, Basis `kandidat/319` (60adbc840).

- Der Befund stimmt, der Rückfall ist gebaut. Mit ComfyUI-RMBG bleibt alles wie bisher.
- Beide Wege liefen echt auf dem Mac, mit ComfyUI 0.46.0. Unter Windows und in der gebauten App lief es noch nicht, im PR steht deshalb weiter „Refs“.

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

## Echter Lauf (28.12.2026)

Mac (M5 Pro), ComfyUI 0.46.0 am Stand a277b5bf2, den LU selbst einrichtet. Eigene Wegwerf-Umgebung in einer Sandbox ohne Netz, danach gelöscht. Davids Programme und Daten waren nicht beteiligt. Bedient wurde die echte Oberfläche im unsichtbaren Browser. Testbild ist die KI-Figur aus `public/create-presets/your-character.webp`.

| | ohne RMBG | mit RMBG |
|---|---|---|
| Vorher | keine Modelldatei: Karte mit 444 MB erscheint | keine Karte |
| „Download & install“ | verlangt genau eine Datei, `background_removal/birefnet.safetensors`. Kein Node-Paket, kein Neustart | nicht nötig |
| Graph | die sechs Bausteine von oben | LoadImage → RMBG → SaveImage, gleich wie im Kandidaten |
| Rechenzeit in ComfyUI, erster Lauf | 10,5 s | 11,6 s |
| Gesicht (Deckkraft von 255) | 254 | 255 |
| Ecken und Hintergrund | 0 | 0 |
| Durchsichtig / deckend | 68,2 % / 29,1 % | 68,4 % / 29,5 % |
| Unter dem Bild steht | BiRefNet | RMBG-2.0 |

**Die Maske ist richtig herum:** Das Motiv steht, der Hintergrund ist weg.

**Qualität:** fast gleich. Im Mittel weicht die Deckkraft um 0,9 von 255 ab, bei 0,5 % der Punkte deutlich. An den Haarspitzen ist RMBG-2.0 etwas schärfer, BiRefNet etwas weicher. Das ist ein einziges Bild.

![Vergleich und Karte](issue-436.png)

Einschränkungen:
- Die Datei kam nicht über den Downloader von LU, sondern vorab geladen und mit derselben Prüfsumme geprüft. Der Rust-Teil ist nachgebildet.
- Von ComfyUI-RMBG liefen nur die drei Dateien, die der Baustein braucht, am gepinnten Stand 58f1947a. Sie und der Code des Modells wurden vorher ganz gelesen. Die `requirements.txt` des Pakets wurde nicht installiert, die Zurückstufung ist also gelesen und nicht vorgeführt.
- Die Zeile „Removing the background...“ war nicht zu sehen, weil die Fortschrittsmeldungen über den Rust-Teil laufen. Sie ist nur im Test belegt.

## Tests

| Was | Kandidat | mit Fix |
|---|---|---|
| `cutout-on-core-nodes-436.test.ts` (neu), beide Wege, Maske richtig herum | 4 von 6 rot | 6 von 6 grün |
| `cutout-setup-without-the-pack-436.test.tsx` (neu), Einrichtung | 2 von 3 rot | 3 von 3 grün |
| ganze Vitest-Reihe | | 29666 bestanden, 127 übersprungen, 0 Fehler |
| 8 Browsertest-Dateien mit Einrichtungskarten, Cutout oder Downloads | | 109 bestanden, 0 Fehler |

- Die übrigen Fälle der neuen Dateien sind Gegenproben: mit RMBG, und mit altem ComfyUI.
- Rot auf dem Kandidaten zeigte sich mit einem kleinen eigenen Starter, weil Vitest da noch blockiert war. Dabei wurde im ersten neuen Test eine Einbindung ersetzt, die es dort nicht gibt.
- `cutout-stage.test.tsx` und `wrapper-node-names.test.ts` sind angepasst: neuer Kartentext, zwei neue Bausteine.
- `tsc -b` und eslint der geänderten Dateien: grün. Rust ist nicht geändert, die App wurde nicht gebaut.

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

**Sein echter Lauf:** ComfyUI 0.50.0, Linux, RX 7900 XTX, RMBG ausgeblendet, 3 s. Der Anteil durchsichtiger und deckender Pixel sei gleich wie bei RMBG-2.0 (83 % und 14 %). Der Graph ist derselbe wie hier, und der eigene Lauf oben passt dazu.

**Übernehmbar?** Sicher ja, vollständig nein. Der Code ist sauber, löst aber gerade den Fall nicht, um den es im Issue geht: jemand ohne Modell bekommt weiter das Zusatzpaket. Mit „Fixes #436“ würde ein Merge das Issue trotzdem schließen. Beide PRs ändern dieselben Stellen, deshalb nur einen nehmen.

Vorschlag: diesen PR nehmen, #437 mit Dank schließen und den Melder im Changelog nennen. Die Entscheidung liegt bei David.

## Aufgaben für die Windows- und Beweis-Session

In der gebauten App:

1. ComfyUI 0.46.0 ohne ComfyUI-RMBG, `models/background_removal` leer. Create, Cutout: Die Karte nennt 444 MB. Knopf drücken. Erwartet: nur die BiRefNet-Datei wird geladen, `custom_nodes` und `pip freeze` sind unverändert.
2. Ein Foto freistellen. Erwartet: Das Motiv steht, der Hintergrund ist durchsichtig, während des Laufs steht „Removing the background...“.
3. Auf dem Handy ein Bild auf dem Computer freistellen, ohne ComfyUI-RMBG.

## Restzweifel

- LU nimmt nur die Datei `birefnet.safetensors`. Andere BiRefNet-Dateien im selben Ordner bleiben unbeachtet, weil ComfyUI manche davon ablehnt.
- Glas, Rauch und Ähnliches sind nicht verglichen.

## Antwortentwurf für das Issue (nicht gesendet)

> thanks for the detailed report, you were right. in 4.0.0 remove background also works without the extra pack. lu then uses what comfyui already has and only downloads one model file, 444 mb. if you set up local 3d before, that file is already there. your python packages stay as they are.
>
> if you have the pack installed, lu keeps using it like before. i compared both on a portrait and they look almost the same, the pack is a bit sharper on single hairs. thanks for your pull request and for the test on your card too.
