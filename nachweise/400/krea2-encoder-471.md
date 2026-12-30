# Krea 2 nahm den großen Text-Encoder, obwohl der kleine da war (#471)

## Ursache
`findMatchingCLIP` in `src/api/comfyui.ts` nahm für Krea 2 die erste passende Datei aus ComfyUIs Liste. Die ist nach Namen sortiert, und „bf16“ steht vor „fp8“ und „int8“.

Den großen Encoder lädt LU selbst: `qwen3vl_4b_bf16.safetensors` (8,9 GB) gehört zu den Dateien für das Training auf Krea 2 (`src/lib/train-bases.ts`). Den kleinen lädt LU zum Erzeugen. Wer trainiert hat, kann also beide haben.

## Fix
Sind beide Größen da, nimmt LU fp8 oder int8. Ist nur der große da, läuft es mit dem großen weiter. Zwischen fp8 und int8 bleibt es bei der ersten Datei der Liste.

FLUX.3 Klein liest denselben Encoder und hatte dieselbe Zeile direkt darüber. Dort gilt jetzt dieselbe Regel.

Grenze: Hat jemand eine eigene große Fassung und dazu eine kleine, nimmt LU jetzt auch dort die kleine. Eine Auswahl dafür gibt es bei Krea 2 und FLUX.3 nicht, vorher entschied der Dateiname.

## Training
Unverändert. Es sucht `qwen3vl_4b_bf16.safetensors` mit genauem Namen (`te_candidates` in `src-tauri/src/commands/trainer.rs`, Suche in `resolve_base_file`) und benutzt `findMatchingCLIP` nicht. Ein Test hält den Namen in Download und Trainer fest.

## Beweis
`src/api/__tests__/krea2-small-encoder-471.test.ts` liest den Dateinamen aus dem fertigen Ablauf, beim Stilfall mit geprüftem Referenz-Knoten:
- alter Code: 5 von 10 rot (Krea 2 mit Stilreferenz bei int8 und fp8, ohne Referenz, im Unterordner, FLUX.3), die 5 Gegenproben grün
- neuer Code: 10 grün
- Vitest gesamt 29.645 bestanden, 127 übersprungen, 0 Fehler. `tsc -b` sauber, eslint auf den geänderten Dateien sauber
- Browsertests nicht gelaufen: keine Oberfläche geändert

## Dieselbe Falle bei anderen Modellen (nicht geändert)
Mit einem Wegwerf-Test nachgestellt, Listen nach Namen sortiert:

| Modell | installiert | LU nimmt |
|---|---|---|
| Qwen-Image 2.1 | qwen3vl_8b_bf16 + qwen3vl_8b_int8_convrot | bf16 |
| FLUX.1 | t5xxl_fp16 + t5xxl_fp8_e4m3fn | fp16 |
| Mochi | t5xxl_fp16 + t5xxl_fp8_e4m3fn | fp16 |
| Wan | umt5_xxl_fp16 + umt5_xxl_fp8 | fp16 |
| LTX 2.3 | gemma_3_12B_it + gemma_3_12B_it_fp8_scaled | die große |
| HunyuanVideo | qwen3vl_4b_fp8_scaled + qwen_2.5_vl_7b_fp8_scaled | qwen3vl_4b, ein **falsches Modell** |

- Qwen-Image 2.1 wiegt am schwersten: Den großen Encoder (17,5 GB) lädt LU selbst für das Training. Die Wahl liegt in `src/lib/render/qwen-text-encoder.ts`.
- FLUX.1: Das fp16 lädt LU selbst für Mochi.
- HunyuanVideo ist ein anderer Fehler: Die Suche nimmt jede Datei mit „qwen“ im Namen, also auch den Encoder von Krea 2.

## Offen: echter Lauf auf einer Grafikkarte
Hier nicht möglich. Der Melder hat gemessen (RX 7900 XTX, 24 GB, ComfyUI 0.50.0, krea2_turbo-Q8_0.gguf, 1024², 8 Schritte): mit bf16 Abbruch nach 58 s, mit int8 fertig nach 58 s. Das ist seine Angabe, nicht unsere.

Schritte für die Beweis-Session, 24-GB-Karte:
1. In `text_encoders` liegen `qwen3vl_4b_bf16.safetensors` und `qwen3vl_4b_fp8_scaled.safetensors` (oder int8_convrot), dazu Krea 2 Turbo, `qwen_image_vae.safetensors` und `krea2_style_reference.safetensors`. ComfyUI neu starten.
2. LU ohne diesen Fix: Create, Krea 2, 1024 x 1024, 8 Schritte, ein Bild als Referenz, erzeugen. Erwartet: Abbruch wegen Grafikspeicher.
3. ComfyUI neu starten, dasselbe mit diesem Fix. Erwartet: fertiges Bild im Stil der Referenz.
4. In beiden Fällen in ComfyUIs `/history` nachsehen, welcher `clip_name` im CLIPLoader steht, und den höchsten Grafikspeicher notieren.
5. Danach ein Training auf Krea 2 starten, bis der Text-Encoder geladen ist. Es muss die bf16-Datei nehmen.
