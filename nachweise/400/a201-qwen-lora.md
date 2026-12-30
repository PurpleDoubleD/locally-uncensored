# A201: LoRA, Stärke und Schritte kommen bei Qwen richtig an

Meldung: Discord, 30.12.2026, LU 3.1.9. Qwen schreibt im Denkteil das richtige JSON, der Werkzeugaufruf für `image_generate` ist Unsinn.

## Ursache

Die LU Engine (llama.cpp b12977, Commit 1579b0254) baut aus dem Werkzeugschema eine Grammatik, die das Modell beim Schreiben einhält. Wahlfreie Felder eines verschachtelten Objekts sind darin nur in der Reihenfolge des Schemas erlaubt (`_build_object_rule`, `common/json-schema-to-grammar.cpp`). In `settings` stand `steps` vor `lora`. Hatte das Modell `lora` geschrieben, war der Schlüssel `steps` gesperrt, wegen `additionalProperties: true` aber jeder unbekannte erlaubt. Roher Aufruf, Qwen3.5-9B, Seed 1:

    <parameter=settings>
    {"lora": "watercolor_v2.safetensors", "loraStrength": 0.8, "steps}: 30}[": 30}

Zweiter Fehler: Der Dateiname der LoRA landete oft in `character` oder `model`, weil `lora` eine Ebene tiefer stand.

Der Doppeltyp (`string` oder `array`) war nicht der Grund, er ist geblieben. Gelesen wurde die Grammatik in einem llama.cpp-Stand vom 28.10.2026, gemessen mit der ausgelieferten Engine.

## Änderung

- `lora`, `loraStrength` und `steps` sind eigene Argumente, vor `model`.
- `settings` ist ein offenes Objekt, die Felder stehen in der Beschreibung. Ihre Typen prüft LU nach dem Aufruf. Alte Aufrufe mit `settings.lora` gehen weiter.
- Eine als Text geschriebene Liste wird als Liste gelesen. Eine Liste mit einer Stärke gilt für alle LoRAs.
- Ein `model`, das nur die LoRA-Datei wiederholt, wird verworfen.
- Der Text zu `model` nennt das in Create gewählte Modell statt „first installed“.

## Messung

Engine aus LU 3.1.8 (Commit 1579b0254, derselbe wie der Pin des Kandidaten), Kopie auf eigenem Port. KV-Cache Q8_0, Fenster 16k, Denken an, top_k 40, Seeds 1 bis 10. Systemtext und Werkzeuge des Chats aus dem App-Code, vorher `3b671c504`, nachher dieser Zweig. Richtig heißt: genau die genannten LoRAs, Stärken und Schritte, nichts Erfundenes in `model`, `character` oder `steps`.

| Modell | 1 LoRA | 2 LoRAs | LoRA + 30 Schritte |
|---|---|---|---|
| Qwen3.5-9B Q4_K_M | 0 → 10 | 0 → 10 | 1 → 10 |
| Qwen4-35B-A3B Q4_K_M | 10 → 10 | 10 → 10 | 1 → 10 |
| LFM3-1.7B Q4_K_M (Gegenprobe) | 2 → 10 | 2 → 10 | 0 → 10 |
| Qwen3-0.6B Q4_K_M | 0 → 3 | 0 → 3 | 0 → 3 |

Jeweils von 10. Bei Qwen3-0.6B ist das verworfene doppelte `model` eingerechnet, ohne das wären es 0, 2 und 3.

Bitten:

1. Make an image of a red lighthouse at sunset with the LoRA "watercolor_v2.safetensors" at strength 0.8.
2. Make an image of a wooden sailing boat on a lake. Use the LoRAs "watercolor_v2.safetensors" at strength 0.7 and "fine_detail_xl.safetensors" at strength 0.4.
3. Make an image of a mountain village in the snow with the LoRA "watercolor_v2.safetensors" at strength 0.8 and 30 steps.

Rohe Aufrufe, je auf 700 Zeichen gekürzt: `a201-qwen-lora-vorher.json`, `a201-qwen-lora-nachher.json`.

## Offen

- Die gemeldeten Modelle (Qwen 3.8 27B, Qwen3.6 27B, Qwen3-4B, Qwen3-VL-8B) lagen nicht auf dem Mac. Qwen3-4B schreibt Aufrufe wie Qwen3-0.6B als ein JSON-Objekt. Für dieses Format ist nur das 0.6B gemessen, und das bleibt schwach.
- Gemma 4 und Ollama sind nicht gemessen, KV-Cache f16 auch nicht.
- Kein echtes Bild gerendert, gemessen ist der Aufruf bis zum Werkzeug.
- Bei Modellen mit JSON-Format gilt die feste Reihenfolge auch auf der obersten Ebene, bei jedem Werkzeug.
