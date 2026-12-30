# Denkstufen für alle lokalen Modelle, die denken

Stand 30.12.2026, Zweig `feat-400-thinking-levels`, abgezweigt von `kandidat/319`.

Anlass: Bei Qwen gab es für manche Nutzer nur Denken an oder aus, gewünscht waren Stufen von niedrig bis max.

## Kurz

- **LU Engine:** vier Stufen für jedes Modell, das denkt: Low, Medium, High, Max. Vorher waren es drei, ohne Max.
- **Ollama:** der Stufenwähler erscheint zum ersten Mal, mit den Stufen, die Ollama für das Modell nennt.
- **Nur an/aus oder gar kein Denken:** der Knopf ist grau und sagt es.
- Ohne eigene Wahl steht der Knopf wie bisher auf Default, und die Anfrage bleibt, wie sie war.

## Was die Modelle können und was LU anbietet

Quellen: Modellkarten auf Hugging Face, die Chat-Vorlagen in den GGUF-Dateien des Katalogs (63 Stück), llama.cpp
b12977 (unser Stand) und Ollama v0.40.26. Jede Vorlage lief durch unsere Engine; die Spalte „eigene Stufen“
ist deren Antwort auf `/props`, nicht geraten.

| Familie | eigene Stufen laut Karte | LU Engine vorher | LU Engine jetzt | Ollama jetzt (vorher: nirgends Stufen) |
|---|---|---|---|---|
| Qwen 4 | low, high, xhigh | L M H, xhigh unerreichbar | L M H Max (= xhigh) | L H Max; GGUF von Hugging Face: L H |
| Qwen 3.8 | low, medium, xhigh | L M H | L M H Max | L M Max |
| Qwen 3.5, 3.6, 3.8 Distill, Ornith, Holo, Agents-A1, FrogNano, MiMo Distill | nur an/aus | L M H (Budget) | L M H Max (Budget) | grau, nur an/aus |
| Gemma 4, Artemis, Orion | nur an/aus | L M H (Budget) | L M H Max (Budget) | grau, nur an/aus |
| LFM3, LFM 2.5 | nur an/aus oder immer an | L M H (Budget) | L M H Max (Budget) | grau |
| GLM 4.7 Flash | nur an/aus | L M H (Budget) | L M H Max (Budget) | grau |
| GLM 5.3 | low, high, max | L M H, Max fehlte | L M H Max | L H Max |
| GLM 5.2 | high, max | L M H | L M H Max | nicht im Ollama-Katalog |
| DeepSeek V4 Flash | low, high, max | L wurde als „high“ gesendet | L M H Max, L ist wirklich low | nach Ollamas Angabe |
| gpt-oss | low, medium, high | L M H | L M H (kein Max) | L M H |
| Inkling 2 Mini | stufenlos, low bis max | L M H | L M H Max | L M H Max |
| Granite 4.2 | low und voll | L M H | L M H Max | nach Ollamas Angabe |
| Nemotron 3 / 3.5 | an/aus, 3.5 dazu „medium“ | L M H (Budget) | L M H Max | 3.5: M Max |
| Mistral Small 4, Medium 3.5 | none, high | **Think an tat nichts** | denkt jetzt, L M H Max (Budget) | nach Ollamas Angabe |
| Kimi K3 | low, high, max | L M H | L M H Max | nicht im Ollama-Katalog |
| Qwen3-Coder, Qwen3-VL Instruct, Phi-4 Mini, Ministral 3, Devstral 2, Rocinante | denken nicht | **zeigten L M H** | grau, sobald das Modell einmal lief | grau oder kein Think |

„Budget“ heißt: Die Engine beendet das Denken nach N Tokens. Low 1024, Medium 4096, High 16384, Max ohne Grenze.
Bei Modellen mit eigenen Stufen gehen beide zusammen raus.

**Andere Anbieter.** LM Studio nennt je Modell seine Stufen (low, medium, high oder nur an/aus), LU zeigt genau die,
daran ändert sich nichts. Ein Budget nimmt LM Studio laut Doku nicht. Ein selbst gestarteter llama.cpp-Server ab b11960
bekommt jetzt dieselben Stufen wie die LU Engine. KoboldCpp bleibt, wie es war.

**Handy.** Die Engine auf dem Handy beendet das Denken nach eigener Regel und liest keine Stufen. Der Wähler zeigte sie
trotzdem an; er ist dort jetzt weg.

## Gemessen

Unsere Engine (b12977) auf einem M5 Pro, mit denselben Feldern, die LU sendet. Drei Fragen (Rechnen, Zählen, Reiseplan),
je Frage 2 oder 3 Läufe. Zahlen: Denk-Tokens im Mittel. Alle Modelle aus den Katalogquellen, SHA-256 geprüft.

| Familie | Datei | Low | Medium | High | Max | Läufe je Stufe |
|---|---|---|---|---|---|---|
| Qwen 4 | Qwen4-35B-A3B IQ1_M | 914 | 2.596 | 3.924 | 7.083 | 6 |
| Qwen 3.8 | Qwen3.8-27B UD-IQ2_S | 620 | 1.537 | 1.442 | 1.433 | 6 |
| Qwen 3.5 | Qwen3.5-4B Q4_K_M | 1.023 | 4.010 | 8.334 | 9.044 | 9 |
| Gemma 4 | gemma-4-E2B Q4_K_M | 846 | 1.622 | 1.630 | 1.656 | 9 |
| LFM3 | LFM3-1.7B Q4_K_M | 1.024 | 3.573 | 7.310 | 7.357 | 9 |
| LFM 2.5 | LFM2.5-2.6B Q4_K_M | 1.012 | 2.711 | 5.156 | 4.444 | 9 |
| GLM 4.7 | GLM-4.7-Flash IQ3_M | 921 | 2.211 | 5.580 | 3.922 | 6 |
| gpt-oss | gpt-oss-20b Q4_K_M | 360 | 2.281 | 5.795 | (= High) | 6 |
| Granite 4.2 | granite-4.2-3b Q4_K_M | 419 | 3.260 | 4.722 | 4.805 | 9 |
| Nemotron 3 | Nemotron-3-Nano-4B Q4_K_M | 669 | 883 | 883 | 827 | 9 |
| Inkling 2 | Inkling-2-Mini IQ2_XXS | 567 | 1.202 | abgebrochen* | nicht gemessen | 6 |

\* Inkling läuft auf dem Mac nur auf dem Prozessor (rund 6 Tokens je Sekunde). Bei High dachte ein Lauf länger als
14.600 Tokens, danach wurde abgebrochen. Low gegen Medium ist gemessen.

Lesart:
- **Low denkt bei jeder Familie auf der LU Engine kürzer als High und Max.**
- High und Max unterscheiden sich nur, wenn ein Modell von selbst über 16.384 Tokens hinaus denkt. Liegen beide darunter,
  ist der Unterschied Zufall. Das gilt auch für Medium bei Modellen, die von sich aus kurz denken (Nemotron, Gemma).
- **gpt-oss:** Das Budget greift nicht. Mit Grenze 60 dachte es trotzdem rund 4.000 Zeichen lang. Low bis High kommen
  dort allein vom Modell, deshalb kein Max.

### Grenze der Budget-Stufen

Das Budget begrenzt den Denkblock, nicht die Antwort. Bei schweren Rechenaufgaben rechnet ein kleines Modell nach dem
Schnitt in der sichtbaren Antwort weiter (LFM3 1.7B: bis 13.000 Tokens, einzelne Läufe bei Qwen 3.5 4B und LFM 2.5
bis zur Obergrenze von 19.000). Bei den leichteren Fragen kam das selten vor. Ein Abschlusssatz am Ende des Denkens, wie
Qwen ihn empfiehlt, half nicht: zwei Formulierungen gemessen, gleich lange Antworten. Er ist nicht eingebaut.

### Qwen 3.8 über Ollama

Ohne Budget zählt hier nur das Wort, das LU schickt. Derselbe Prompt, ohne Budget, Qwen3.8-27B UD-IQ4_XS, 18 Läufe je Stufe:

| Low | Medium | Max (xhigh) |
|---|---|---|
| 837 | 1.096 | 1.442 |

In einem getrennten Ollama 0.40.26 wurden alle Wörter geprüft: `low` und `medium` gehen durch, `xhigh` lehnt es
bei einer GGUF von Hugging Face ab (400), an `max` scheitert die Vorlage (500). „An“ ist dort xhigh, deshalb sendet Max
„an“. Lehnt Ollama ein Wort ab, fragt LU einmal mit „an“ nach, und die Antwort kommt trotzdem.
Eine kleine Stichprobe direkt in Ollama mit einer sehr stark verkleinerten Datei (IQ2_S, 6 Läufe) zeigte keine klare
Reihenfolge (Low 1.332, Medium 1.446, Max 1.011). Der Unterschied ist bei Qwen 3.8 in Ollama also da, aber kleiner als auf der
LU Engine, wo das Budget dazukommt.

Im echten Fenster (Browser, dieses Ollama): Default, Low, Medium, Max, Default. Mit Low kam `think: "low"` an.

## Geprüft

- 35 Tests sind ohne die Änderung rot und mit ihr grün.
- Volle Testreihe 29.680 grün, 127 übersprungen. Typprüfung und ESLint grün.
- 19 zugehörige Browser-Testdateien: 75 grün, 4 übersprungen (nicht alle 212 Dateien).
- Nicht in der gebauten App geprüft, nur im Browser mit echtem Ollama und die Engine direkt.

## Offen

- **Nicht gemessen, weil zu groß für diesen Rechner:** DeepSeek V4 Flash, GLM 5.2 und 5.3, Kimi, Mistral Small 4 und
  Medium 3.5. Belegt ist dort nur, welcher Text je Stufe im Prompt steht (`/apply-template` mit der echten Vorlage).
- Bei LU-Engine-Modellen stehen die vier Stufen da, bis das Modell einmal geladen ist; erst dann weiß LU, ob es denkt.
- „Think budget“ in den Einstellungen wirkt bei gpt-oss nicht, aus demselben Grund. Bestand schon vorher.
- GLM 4.7 Flash als IQ2_XXS schrieb in der Messung ohne Ende, mit und ohne Budget. Als IQ3_M nicht.
