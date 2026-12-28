# Issue #359: FLUX.3 Image Klein läuft mit dem FLUX.1-Graphen

## Ursache
LU erkannte die Familie am Dateinamen. `flux3-image-klein-…` enthält „flux“ und galt deshalb als FLUX.1. LU lud dazu die Textmodelle T5 und CLIP-L und die VAE `ae.safetensors`. T5 liefert 4096 Werte je Wort, FLUX.3 erwartet 20480 (acht Schichten aus Qwen3-VL 4B). Genau das sagt die Meldung „256x4096 and 20480x3072“. Der Dateikopf half nicht, weil LU das FLUX.3-Layout nicht kannte.

## Stand
- **v3.1.9 (veröffentlicht): Fehler vorhanden.**
- **`kandidat/319` (60adbc840): behoben**, durch `dc329f19e` und `0903f87ed`. Kein Rest gefunden, am App-Code wurde hier nichts geändert.
- Neu in diesem Zweig: nur ein Oberflächentest und dieser Nachweis.
- **Offen: ein echtes Bild.** Bei uns ist noch keines mit FLUX.3 gerechnet worden.

## Messung (27.12.2026)
Create, Image, Modell gewählt, Text getippt, Create geklickt. Der Graph wurde bei einem nachgebildeten ComfyUI abgefangen, in dem die Dateien von FLUX.1 und FLUX.3 nebeneinander liegen.

| | v3.1.9 | `kandidat/319` |
|---|---|---|
| Schild am Modell | FLUX | FLUX.3 |
| Textmodell | `DualCLIPLoader`, T5 + CLIP-L, Typ `flux` | `CLIPLoader`, `qwen3vl_4b_int8_convrot`, Typ `flux3` |
| VAE | `ae.safetensors` | `flux2-vae.safetensors` |
| Leeres Bild | `EmptySD3LatentImage` | `EmptyFlux2LatentImage` |
| Schritte / CFG, distilled | 20 / 1 | 16 / 1 |
| Schritte / CFG, base | 20 / 1 | 50 / 3,5 |
| Umbenannte Datei ohne „flux3“ im Namen | kein Graph abgeschickt | FLUX.3-Graph, Familie aus dem Dateikopf |

Oben v3.1.9, unten Kandidat:
![Schild am Modell](issue-359.png)

Verdrahtung am KSampler, Schritte, CFG, Sampler, Scheduler und Dateinamen stimmen mit den offiziellen ComfyUI-Vorlagen `image_flux3_klein_distilled_t2i` und `image_flux3_klein_t2i` überein. Einziger Unterschied: Die Vorlagen haben zusätzlich einen Prompt-Verlängerer (Qwen3.5 9B). LU lässt ihn weg, er ist für das Bild nicht nötig.

ComfyUI kann FLUX.3 ab 0.41.0. LU installiert 0.46.0, das reicht. Bei einem älteren ComfyUI ohne den Typ `flux3` sagt LU laut Code, dass ComfyUI aktualisiert werden muss (nicht eigens getestet).

## Tests
- `src/api/__tests__/flux3-image-klein.test.ts` (schon im Kandidaten): v3.1.9 7 von 7 rot, Kandidat 7 von 7 grün.
- `e2e/flux3-klein-own-graph.spec.ts` (neu): distilled, base und umbenannte Datei. v3.1.9 3 von 3 rot, Kandidat 3 von 3 grün.
- Erkennung am Dateikopf (`model_sniff.rs`): Funktion und Test einzeln übersetzt. v3.1.9 rot, Kandidat grün. Der ganze Rust-Lauf wurde nicht gefahren.
- `vitest run src/api` und zwei Nachbartests: 6322 grün, 11 übersprungen. `tsc -b` und eslint der neuen Datei grün.

## Abgleich mit PR #360 (patmansk)
Nur gelesen, nichts daraus ausgeführt. Der Inhalt steckt vollständig im Kandidaten. Abweichend sind nur die Adressen der zwei Begleitdateien samt Hinweistext: Der PR zeigt auf das gesperrte Repo von Black Forest Labs, der Kandidat auf die freien Kopien von Comfy-Org. Größe und SHA-256 beider Dateien sind laut Hugging Face gleich.

## Aufgabe für die Beweis-Session (Windows, purple)
**Auf dem Mac nicht möglich:** LU nutzt dort kein ComfyUI (`MACOS_COMFY_REFUSAL`), und die Dateien liegen nicht auf dem Rechner.

| Datei | Ordner in `ComfyUI/models` | Größe | Quelle | SHA-256 |
|---|---|---|---|---|
| `flux3-image-klein-int8-convrot.safetensors` | `diffusion_models` | 5.827.874.779 Byte (5,83 GB) | `black-forest-labs/flux-3-image-klein-comfy`, Ordner `diffusion_models` | `847d8933548afd93df4af2cac2498e70891bf28d9dae06d695f536992e168fe2` |
| `qwen3vl_4b_int8_convrot.safetensors` | `text_encoders` | 4.858.559.240 Byte (4,86 GB) | `Comfy-Org/Krea-2`, Ordner `text_encoders` | `32de113cbf8282b02cbff0794b637b9d6676da09314a1db5a30bcea9bf4ee01c` |
| `flux2-vae.safetensors` | `vae` | 336.211.292 Byte (0,34 GB) | `Comfy-Org/vae-text-encorder-for-flux-klein-4b`, Ordner `split_files/vae` | `868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3` |

Zusammen 11,02 GB, alles auf huggingface.co. Das Modell selbst ist gesperrt: **David muss sich dort anmelden und die Lizenz (flux-kommunity-license) annehmen.** Ohne Anmeldung antwortet die Seite mit 401. Die anderen zwei Dateien sind frei. LU lädt sie über Models, „FLUX.3 Image Klein Companion Files“.

1. Vorher nachsehen, ob Textmodell oder VAE schon da sind (Krea 2 und FLUX 2 nutzen dieselben).
2. Gegenprobe mit v3.1.9: `t5xxl`, `clip_l` und `ae.safetensors` müssen vorhanden sein. Create, Image, Modell wählen, Create. Erwartet: „mat1 and mat2 … 256x4096 and 20480x3072“. Fehlen diese drei Dateien, meldet v3.1.9 stattdessen eine fehlende Datei.
3. v4.0.0: Am Modell steht „FLUX.3“. Gleicher Text, 1:1, Standard. Erwartet: ein sauberes Bild, kein Fehler.
4. ComfyUI-Verlauf (`/history`): `CLIPLoader` mit Typ `flux3`, 16 Schritte, CFG 1.
5. Textmodell kurz an einen anderen Ort legen: LU muss es beim Namen nennen und auf den Model Manager verweisen. Danach zurücklegen.
6. Heruntergeladenes wieder löschen, aber nur, was für diesen Test geladen wurde.

Das Modell `base` (5,81 GB, gleiches Repo) ist für das Schließen nicht nötig.

## Restzweifel
- Kein echtes Bild bei uns. Laut PR #360 hat der Melder mit seinem Graphen ein Bild gerechnet (Linux, RX 7900 XTX). Das ist seine Angabe, nicht unsere Messung.
- Die Oberfläche lief im Browser mit nachgebildetem Rust-Teil, nicht in der fertigen App.
- Die Schichtnamen für den Dateikopf stammen aus dem Quelltext von ComfyUI, nicht aus der gesperrten Datei selbst.
- „Edit“ mit FLUX.3 und GGUF-Fassungen anderer Anbieter gehören nicht zum Issue und sind nicht geprüft.

## Antwortentwurf #359
> thank you for the clear report and for the fix you sent along. lu took flux.3 klein for the older flux.1 and loaded the wrong helper files. in 4.0.0 it is recognised as flux.3, also when the file was renamed, and it loads the right ones. if the two helper files are missing you can get them in the model manager. your work is in there with credit.
