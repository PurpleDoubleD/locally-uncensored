# FLUX.3 Klein: Bearbeiten ändert das ganze Bild (Nachtrag zu #359)

## Ursache
LU hat das Ausgangsbild nicht als Vorlage übergeben, sondern zu 70 % verrauscht und neu malen lassen (img2img). Das Modell erfuhr nie, wie das Bild vorher aussah. Deshalb änderten sich auch Wand, Tür und Form. Bei Stärke 1 (nur über den Chat möglich) fiel das Bild sogar ganz weg.

## Abgleich mit der offiziellen Vorlage
Quelle, nur als Text gelesen: `Comfy-Org/workflow_templates` 0b7d926a, `image_flux3_klein_distilled_image_edit` und `image_flux3_klein_image_edit`. Knoten: `comfy_extras/nodes_edit_model.py`, in ComfyUI 0.41.0, 0.46.0 und 0.50.0 bytegleich.

| | LU bisher | Vorlage | LU jetzt |
|---|---|---|---|
| Ausgangsbild | `VAEEncode` in voller Größe | `ReferenceMultiLatent`, 1 Megapixel | wie Vorlage |
| Bild hängt als Vorlage am Text | nein | ja, an positiv und negativ | wie Vorlage |
| Start des Samplers | das verrauschte Ausgangsbild | leeres Bild in Form der Vorlage | wie Vorlage |
| Denoise | 0,7 (Regler) | 1 | 1, Regler ausgeblendet |

Bewusst nicht übernommen:
- **Prompt-Verlängerer** (Qwen3.5 9B): in der Vorlage selbst ausgeschaltet.
- **`<ref_image_0>` im Text**: Die Vorlage schreibt es in ihre Beispieltexte. LU schickt den Text so, wie er getippt wurde.
- **Negativ beim destillierten Modell**: Die Vorlage nullt ihn, LU schickt den leeren Text. Bei CFG 1 rechnet ComfyUI das Negativ nicht mit.
- **CFG beim Base-Modell**: Der Regler der Bearbeitungsvorlage steht auf 1, ihre Notiz und die Text-zu-Bild-Vorlage sagen 3,5. LU bleibt bei 3,5.

## Folgen für den Nutzer
- Das Ergebnis hat rund 1 Megapixel in der Form des Ausgangsbildes, wie in der Vorlage. Vorher blieb die volle Größe. Größer geht es mit Native HiRes.
- „Edit strength“ und „Denoise (raw)“ sind bei FLUX.3 weg, weil der Ablauf sie nicht liest.
- Fehlt der Knoten, bittet LU um ein ComfyUI-Update, statt das ganze Bild neu zu malen.
- Eine gemalte Maske lehnt LU bei FLUX.3 weiter mit einer klaren Meldung ab.

Regler vorher, danach weg:
![vorher](flux3-klein-edit-vorher.png)
![nachher](flux3-klein-edit-nachher.png)

## Beweis am erzeugten Ablauf
- `src/api/__tests__/flux3-klein-edit-reference.test.ts`: vorher 9 von 12 rot, die 3 Gegenproben grün. Jetzt 12 grün. Prüft auch mehrere Bilder je Lauf und Native HiRes.
- `image-refs-in-the-strip.test.tsx`: 2 neue Fälle für die Regler, vorher rot, jetzt grün.
- `e2e/flux3-klein-edit-reference.spec.ts`: Bild rein, Text, Create, abgeschickter Ablauf bei nachgebildetem ComfyUI. Alter Code 2 von 2 rot, jetzt 2 von 2 grün.
- **Andere Modelle:** 75 Abläufe (15 Modelle, je Erzeugen, Bearbeiten, Bearbeiten mit Stärke 1, Maske, Vorlagenbilder) vor und nach dem Umbau verglichen. Geändert haben sich nur die zwei FLUX.3-Bearbeitungen. Wo ein Modell etwas ablehnt, wurde die Meldung verglichen. ERNIE-Image brach in dieser Nachbildung immer mit fehlendem Textmodell ab.
- Vitest gesamt 29.649 bestanden, 0 Fehler. `tsc -b` und eslint sauber.
- Alle Browsertests (Chromium): 873 grün, 123 übersprungen, 12 rot. Keiner der 12 kommt von hier:
  - 7 (Diktat, Mikrofon) brauchen einen Browser, der auf dem Mac fehlt. Sie sind also nicht geprüft.
  - 4 (`memory-import-dedupe`, `memory-import-history`, zweimal `remote-memory:85`) sind ohne diese Änderung genauso rot.
  - `character-hub:199` wackelt: mit und ohne diese Änderung je 4 von 8 rot. Nach Swap zeigt Motion Control manchmal „Sam“ statt „Bean“.

## Fremder Commit 4b2728519 (PR #360)
Vollständig gelesen, nichts davon ausgeführt oder übernommen.
- **Unbedenklich:** nur Ablauf, Regler und Tests. Keine Netz- oder Shell-Aufrufe, keine neuen Pakete.
- **Diagnose richtig.** Sein Ablauf kommt laut Quelltext auf dasselbe, mit einzelnen Knoten statt dem einen der Vorlage.
- **Eine Aussage stimmt nicht:** „A run with a mask still goes the old way“. LU lehnt eine Maske bei FLUX.3 ab.
- Bei ihm fehlt die Größenangabe für Native HiRes.

## Offen: echter Lauf auf einer Grafikkarte
Das Modell liegt nicht auf dem Mac, und LU nutzt dort kein ComfyUI. Laut Melder ändert sich mit dem gleichwertigen Ablauf nur das Fahrrad (RX 7900 XTX, 50 s). Das ist seine Angabe, nicht unsere Messung.

Schritte (Windows, Dateien siehe `issue-359.md` in PR #423):
1. Create, Edit, FLUX.3 Klein, ein Foto mit klarem Hintergrund.
2. „make the bicycle blue“, Create. Erwartet: nur das Fahrrad ändert sich.
3. Gegenprobe mit dem Stand vor diesem PR, gleicher Seed: Auch der Hintergrund ändert sich.
4. Zwei Bilder je Lauf und einmal Native HiRes. Erwartet: kein Fehler.

## Antwortentwurf #359
> you were right, lu repainted the whole picture instead of reading it as the starting point. in 4.0.0 flux.3 klein gets your picture as a reference, the way the official template does it, so only what you ask for should change. the strength slider is gone for this model because it has nothing to do anymore. thank you for finding it and for testing it so carefully.
