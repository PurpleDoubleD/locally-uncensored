# Welchen Text-Encoder LU nimmt, wenn mehrere im Ordner liegen (Folge zu #471)

Baut auf PR 472 auf.

## Die Regel, eine Stelle: `src/lib/render/encoder-tier.ts`
1. LU nimmt weiter die erste passende Datei aus ComfyUIs Liste.
2. Ist das eine große und derselbe Encoder liegt auch klein da (int8, fp8), nimmt LU die kleine.
3. Eine andere Fassung wird nie eingetauscht: Wer bei Wan einen eigenen bf16-Encoder ohne Filter liegen hat, behält ihn neben dem offiziellen fp8.
4. Die beiden Dateien, die LU nur für das Training lädt (`qwen3vl_4b_bf16`, `qwen3vl_8b_bf16`), kommen beim Erzeugen als letzte dran.
5. Ein einfaches `fp8_e4m3fn` ohne „scaled“ zählt nicht als kleine Fassung, es ist die schlechtere Umwandlung.

## Je Modell
| Modell | vorher | jetzt | offizielle Vorlage |
|---|---|---|---|
| HunyuanVideo | jede Datei mit „qwen“, also auch die von Krea 2 | nur Qwen 2.5 VL oder llava_llama3, sonst Hinweis auf den Download | qwen_2.5_vl_7b_fp8_scaled (1.5), llava_llama3_fp8_scaled (1.0) |
| Qwen-Image 2.1 | bf16 (17,5 GB) | int8 (8,7 GB) | int8_convrot |
| Wan 2.1 und 2.2 | fp16 | fp8_scaled | fp8_e4m3fn_scaled |
| LTX 2.3 | volle Datei | fp8_scaled | meist fp4_mixed, also noch kleiner |
| Krea 2, FLUX.3 | seit 472 klein | klein, eigene Fassungen bleiben | siehe 472 |
| FLUX.1, Mochi | fp16 | **unverändert fp16** | siehe unten |

HunyuanVideo nahm als letzten Ausweg auch den Encoder von Wan. Auch das ist ein falsches Modell und jetzt weg. FramePack hatte in `findMatchingCLIP` dieselbe lose Suche und nimmt dort nur noch llava. Der eingebaute FramePack-Ablauf benutzt diese Stelle nicht, nur geladene fremde Abläufe.

Gegenüber 472 ändert sich bei Krea 2 und FLUX.3 ein Fall: Eine eigene große Fassung wird nicht mehr gegen die offizielle kleine getauscht.

## Bewusst nicht umgestellt
- **FLUX.1:** ComfyUIs Seite empfiehlt fp16 ab 32 GB Arbeitsspeicher. Die kleine Datei, die LU anbietet, ist zudem die Fassung ohne „scaled“.
- **Mochi:** ComfyUIs Seite sagt, die fp8-Dateien liefern schlechtere Qualität. CogVideoX liest dieselbe Datei, ebenfalls unverändert.
- **LTX 2.3 fp4_mixed:** Liegt nur die große und fp4_mixed da, bleibt es bei der großen. Ob fp4 sichtbar schlechter ist, ist hier nicht messbar.

Quellen, am 30.12.2026 nur als Text gelesen: `comfyanonymous/ComfyUI_examples` (flux, mochi) und `Comfy-Org/workflow_templates` Stand 0b7d926a.

## Training
Unverändert. Der Trainer öffnet jede Datei mit genauem Namen (`te_candidates` in `src-tauri/src/commands/trainer.rs`) und benutzt die Auswahl nicht. Ein Test vergleicht die Namen aller Trainingsmodelle zwischen Download und Trainer.

## Beweis
- `src/api/__tests__/encoder-choice-per-family.test.ts`: Dateilisten wie bei ComfyUI sortiert, gelesen wird der fertige Ablauf. Mit dem Code von 472 sind 16 von 35 rot, jetzt 35 grün. Der Test aus 472 bleibt grün.
- Vitest gesamt 29.680 bestanden, 127 übersprungen, 0 Fehler. `tsc -b` und eslint sauber.
- Browsertests nicht gelaufen: keine Oberfläche geändert.

## Aufgefallen, nicht geändert
- **HunyuanVideo, Aufbau des Ablaufs:** Die offizielle Vorlage für 1.5 lädt zwei Encoder (Qwen 2.5 VL und byt5) mit dem Typ `hunyuan_video_15`. LU lädt einen, mit dem Typ `wan`. Ein 1.0-Modell bekommt Qwen 2.5 VL, wenn es installiert ist, obwohl 1.0 llava braucht. Ob das Bild darunter leidet, muss ein echter Lauf zeigen.
- **Qwen-Image 2.1, Einstellung „auto“:** Wer nur die Fassung ohne Filter hatte und dann trainiert, bekommt danach die offizielle große, weil „auto“ die offizielle vorzieht. In den erweiterten Einstellungen lässt es sich umstellen.
- **Qwen-Image 2.1 ohne int8:** Liegen nur bf16 und die fp8-Datei von Ideogram 4 da, nimmt LU die fp8-Datei. Beide heißen Qwen3-VL 8B. Dass die Gewichte gleich sind, ist nicht geprüft.

## Offen: echte Läufe auf einer Grafikkarte
Je Modell beide Größen in `text_encoders`, ComfyUI neu starten, in LU erzeugen, in ComfyUIs `/history` den `clip_name` lesen, höchsten Grafikspeicher notieren, Bild oder Clip ansehen:
1. HunyuanVideo 1.5 mit `qwen_2.5_vl_7b_fp8_scaled` und `qwen3vl_4b_fp8_scaled`. Erwartet: qwen_2.5 und ein Clip, der zum Prompt passt.
2. Dasselbe ohne qwen_2.5. Erwartet: LU nennt die fehlende Datei und bietet sie an.
3. Qwen-Image 2.1 mit bf16 und int8, danach ein Trainingsstart. Erwartet: Bild mit int8, Training mit bf16.
4. Wan 2.1 oder 2.2 mit fp16 und fp8_scaled, LTX 2.3 mit voller Datei und fp8_scaled. Erwartet: jeweils fp8_scaled, gleicher Seed zum Vergleich der Qualität.
