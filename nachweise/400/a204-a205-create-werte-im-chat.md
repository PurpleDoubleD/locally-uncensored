# A204, A205: Bild aus dem Chat nimmt Modell und Größe aus Create

Meldung: Discord, 29. und 30.12.2026, LU 3.1.9, Windows 10, RTX 3090. Baut auf A201 auf (PR 470).

## Ursache

**Modell.** Ließ der Aufruf `model` weg, nahm LU schon in 3.1.9 das in Create gewählte Modell. Die erste Datei im Ordner kam auf anderen Wegen:

- Der Werkzeugtext sagte „auto-select the first installed image model“. Der Einstellungskatalog, den der Chat auch liest, sagte „Image model of the Create tab and of pictures from the chat“. Das ist der gemeldete Widerspruch.
- Ein ungenauer Name wie „sdxl“ passt auf mehrere Dateien, genommen wurde die erste.
- Wörter wie „default“ oder „auto“ galten als Dateiname.
- Konnte die Modellauswahl die Liste nicht lesen, nahm der Lauf die erste Datei.

Welcher Weg es beim Melder war, ist nicht belegt, der Aufruf liegt nicht vor.

**Größe.** Der Chat las sie nie aus Create, sondern nahm die Standardgröße des Modells. Der Katalog nannte daneben `create.size = 1440x2560`.

**Dazu gefunden.** Die Regler in Create sind für alle Tabs dieselben Felder. Stand Create auf Video oder Musik, bekam ein Chatbild Schritte, CFG und Sampler von dort.

## Werte aus Create

„Versprochen“ meint den Werkzeugtext oder den Einstellungskatalog, wie der Chat sie liest.

| Wert | Versprochen in 3.1.9 | Kam an in 3.1.9 | Jetzt versprochen | Kommt jetzt an |
|---|---|---|---|---|
| Bildmodell | Katalog ja, Werkzeug nein | ja, außer in den Fällen oben | ja | ja |
| Videomodell | Katalog ja, Werkzeug nein | ja, außer in den Fällen oben | ja | ja |
| Größe | Wert stand im Katalog | nein | ja, dem Modell angepasst | ja |
| Schritte | Wert stand im Katalog | ja, auf Video und Musik falsch, Mac nein | ja | ja |
| CFG | Wert stand im Katalog | wie Schritte | ja | ja |
| Sampler, Scheduler | Wert stand im Katalog | wie Schritte | ja | ja, auf dem Mac gibt es beides nicht |
| Bilder pro Lauf | nein, „one click on Create“ | nein | nein | nein, ein Aufruf macht ein Bild |
| HiRes | unklar | nein | nein, „made in Create“ | nein |
| Frames, FPS | unklar | nein | nein, „made in Create“ | nein, Clip nimmt die Werte seines Modells |
| Seed | nein, „omit for random“ | nein | nein | nein |
| LoRA, Negativtext | nein | nein | nein | nein, nur wenn der Aufruf sie nennt |

Schritte und CFG gelten, wenn das Modell aus Create läuft. Ein anderes Modell nimmt seine eigenen. Auf dem Mac laufen einige Modelle immer mit ihren eigenen Schritten, in Create genauso.

**Seed.** Ein fester Seed in Create erreicht den Chat nicht, jedes Bild bekommt einen eigenen. Es sieht also nicht jedes Bild gleich aus. Daran ist nichts geändert.

## Regel für die Größe

1. Nennt der Aufruf eine Größe, gilt sie.
2. Nennt er nur ein Seitenverhältnis, gilt es mit der Pixelzahl aus Create.
3. Sonst gilt die Größe aus Create, beim selben Modell und bei einem Modell derselben Familie genau.
4. Eine andere Familie, etwa SD 1.5 statt SDXL, bekommt die Form aus Create mit ihrer eigenen Pixelzahl. So auch, wenn Create auf LU Cloud steht.
5. Hat niemand die Größe in Create verstellt, bleibt das Hochformat für ganze Figuren (GH #142).

Aufträge vom Handy und Chat-Hintergründe bringen ihre eigene Größe mit und bleiben, wie sie waren.

## Belege

`a204-a205-chat-picture-takes-model-and-size-from-create.test.ts` geht vom echten Werkzeug über Modellwahl und Übergabe bis zu dem, was ComfyUI bekommt. Nur ComfyUI ist nachgestellt. 21 Tests: auf dem Stand von PR 470 fallen 12 durch, jetzt keiner.

| Fall | Vorher | Jetzt |
|---|---|---|
| 1440 x 2560 in Create, keine Größe im Aufruf | 1024 x 1024 | 1440 x 2560 |
| dazu „16:9“ im Aufruf | 1360 x 768 | 2560 x 1440 |
| „sdxl“ als Modell, zwei passen | erste Datei | Modell aus Create |
| Create auf dem Video-Tab | 30 Schritte, euler | 33 Schritte, dpmpp_2m |

Der Mac hat einen eigenen Test in `a13-media-tools-mac.test.ts`.

## Messung mit echtem Modell

Der Werkzeugtext hat sich geändert, deshalb noch einmal Qwen3.5-9B Q4_K_M mit demselben Aufbau wie bei A201, je 10 Läufe. Richtig heißt: kein `model`, keine Größe und keine Schritte, die niemand genannt hat.

| Bitte | Richtig |
|---|---|
| Bild ohne Angaben | 10 von 10 |
| Bild in 16:9 | 10 von 10 |
| 1 LoRA mit Stärke | 10 von 10 |
| 2 LoRAs mit Stärken | 10 von 10 |
| LoRA und 30 Schritte | 10 von 10 |

Rohe Aufrufe: `a204-a205-qwen-aufrufe.json`. Andere Modelle sind mit dem neuen Text nicht nachgemessen.

## Offen, nur mit echter Grafikkarte prüfbar

- Ein gerendertes Bild in 1440 x 2560 auf Windows mit ComfyUI, aus Chat und Create im Vergleich.
- Der Grafikspeicher bei großen Bildern: Ob das Chatmodell vorher Platz macht, schätzt LU nach dem Modell, nicht nach der Bildgröße. Zu prüfen auf 12 GB und 24 GB.
- Bearbeiten eines Bildes im Chat mit großer Create-Größe (Qwen-Image 2.1).
