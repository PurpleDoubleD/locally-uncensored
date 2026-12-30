# AnimateDiff Lightning lief mit den Werten des SD-1.5-Modells (#468)

## Ursache
LU hat für jedes Bewegungsmodell die Werte des SD-1.5-Modells in den Ablauf geschrieben. Die Lightning-Werte standen in `MODEL_TYPE_DEFAULTS.animatediff_lightning`, gelesen hat sie nur ein Test.

| | LU bisher | offizieller Ablauf | LU jetzt |
|---|---|---|---|
| Schritte | 25 | 4 | 4 |
| CFG | 7 | 1 | 1 |
| Sampler | euler_ancestral | euler | euler |
| Scheduler | normal | sgm_uniform | sgm_uniform |

Quelle, nur als Text gelesen: `ByteDance/AnimateDiff-Lightning` auf Hugging Face, Stand 027c893e, `README.md` und `comfyui/animatediff_lightning_workflow.json`. Dort steht auch, dass die Schritte zur Datei passen müssen. Es gibt Dateien für 1, 2, 4 und 8 Schritte. LU liest die Zahl deshalb aus dem Dateinamen, ohne Zahl gelten 4.

## Was gilt bei eigenen Werten
Jeder Wert zählt einzeln. Steht er noch auf einem Startwert von LU, nimmt LU den von Lightning. Hat der Nutzer ihn geändert, bleibt er. CFG 2 bei sonst unberührten Werten ergibt also 4 Schritte, CFG 2, euler, sgm_uniform. Die Modellkarte erlaubt andere CFG-Werte ausdrücklich.
Grenze: Wer absichtlich genau einen Startwert einstellt (etwa 25 Schritte), bekommt trotzdem den von Lightning. Der Ablauf kann das nicht unterscheiden.

## Wichtig: In der App ist dieser Weg heute nicht erreichbar
Die Videoauswahl in Create und im Chat liest `getVideoModels()`. SD-1.5-Modelle sind dort nicht dabei, ein bestehender Test hält das fest (`installed-video-inventory.test.ts`, „the Create picker reader is unchanged“). Das gilt auf `master` und `kandidat/319`. Das Paket steht also als installiert da, ist aber in keiner Videoauswahl. Der Melder hat den Ablauf laut Issue direkt mit `buildDynamicWorkflow` gebaut. Der Fehler im Ablauf ist echt, ein Nutzer trifft ihn über die Oberfläche aber nicht. Nur im Code und in Tests geprüft, nicht in einer laufenden App. Hier nicht geändert.

## Zwei Bewegungsmodelle
LU nimmt immer das erste, das ComfyUI nennt, und zeigt nicht an, welches. Mit Lightning und v3 ist das laut Melder Lightning, v3 läuft dann nie. Seit diesem Fix passen die Werte zu dem Modell, das im Ablauf steht. Die Auswahl ist unverändert.

## Beweis
- `src/api/__tests__/animatediff-lightning-sampling-468.test.ts`: vorher 16 von 24 rot, die 8 Gegenproben grün. Jetzt 24 grün. Prüft beide Stellen, die den Ablauf bauen.
- Gegenproben: v3, mm_sd_v15_v2 und AnimateLCM behalten 25 / 7 / euler_ancestral / normal. Ein Bild aus demselben Modell auch.
- `animatediff-lightning-vorher.json` und `-nachher.json`: die erzeugten Abläufe, alter und neuer Code, gleicher Seed. Nur die vier Werte unterscheiden sich.
- Vitest gesamt 29.659 bestanden, 0 Fehler. `tsc -b` sauber, eslint auf den geänderten Dateien sauber.
- Browsertests nicht gelaufen: keine Oberfläche geändert.

## Offen: echter Lauf auf einer Grafikkarte
Das Modell liegt nicht auf dem Mac. Der Melder hat gemessen: 46 s und überzeichnet gegen 16 s und sauber (RX 7900 XTX). Das ist seine Angabe, nicht unsere.

Schritte (Windows, Grafikkarte mit 6 bis 8 GB):
1. In LU unter Models das Paket „AnimateDiff Lightning“ laden (2,8 GB) und ComfyUI neu starten lassen. Der Knoten VHS_VideoCombine muss installiert sein.
2. Im Ordner `nachweise/400`, weil es in der App keinen Weg gibt:
   `curl.exe -X POST http://127.0.0.1:8188/prompt -H "Content-Type: application/json" --data-binary "@animatediff-lightning-vorher.json"`
3. Dasselbe mit `animatediff-lightning-nachher.json`.
4. Beide Clips aus dem Ausgabeordner von ComfyUI ansehen und die Zeiten aus seinem Protokoll notieren. Erwartet: vorher überzeichnet und langsam, nachher natürliche Farben und deutlich schneller.
