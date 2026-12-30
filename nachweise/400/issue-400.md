# Issue #400: „HIPBLAS_STATUS_INVALID_VALUE“ auf einer AMD-Karte

> **Überholt am 30.12.2026:** Die Modelle laufen jetzt wirklich, siehe [amd-int8-400.md](amd-int8-400.md). Hier steht der erste Schritt, die verständliche Meldung. Ihr Text wurde seitdem geändert.

Stand 28.12.2026, Zweig `fix-400-issue-400`, abgezweigt von `kandidat/319` (`60adbc840`).

| Teil | Ergebnis |
|---|---|
| LU zeigt AMDs rohe Fehlerzeile ohne Erklärung und Ausweg | nachgestellt und **behoben** |
| int8-Modelle laufen auf dieser Karte nicht | **offen**, Ursache liegt außerhalb von LU; Umgehung ist Davids Entscheidung |

## Was der Melder geschrieben hat

RX 6650 XT mit 8 GB, Fedora 45, AppImage, Animate mit zwei int8-Fassungen von MiniMax H3. Am 27.12. (22:57 UTC) schickte er
Links zu passenden Fehlern bei PyTorch und ComfyUI und die Antwort eines Chatbots mit Vorschlägen für eine Umgehung. Von uns
steht im Issue **noch kein** Kommentar. LU-Version und ob er `HSA_OVERRIDE_GFX_VERSION` gesetzt hat, sind unbekannt.

Seine Vorschläge und Links habe ich nur gelesen, nichts davon übernommen oder ausgeführt. **Achtung:** In dem verlinkten
ComfyUI-Issue 18693 steht wieder ein Schadcode-Köder (ein PowerShell-Befehl als angebliche Lösung).

## Ursache

int8-Modelle rechnen auf AMD-Karten über einen Baustein (hipBLASLt), den AMD für ältere Karten wie die RX-6000-Reihe nicht
mitliefert. PyTorch nimmt ihn trotzdem, und ComfyUI v0.46.0, die von LU installierte Version, prüft das bei AMD nicht.
So bricht der Lauf beim ersten Rechenschritt ab, und LU reichte die Zeile unverändert durch.

**Belegt:** Quelltext von ComfyUI v0.46.0 (`supports_int8_compute`), gleicher Fehlertext bei PyTorch #204634 (offen) und
bei anderen Nutzern mit RX 6900 XT, dort ausdrücklich mit MiniMax H3 int8.
**Vermutet:** dass es beim Melder genau so ist. Deshalb sagt die Meldung „most likely“.

## Geändert

- `src/lib/amd-int8.ts` (neu): erkennt den Fehler und liefert den Text.
- Create, Chat/Agent und lokales 3D zeigen ihn statt der rohen Zeile. Im Chat steht zusätzlich, dass derselbe Versuch nicht
  wiederholt werden soll.

Der Text nennt zwei vorhandene Wege: ein Modell ohne int8 (Video: FramePack F1 oder Wan 2.2 TI2V 5B, Bild: Juggernaut XL oder
Z-Image Turbo) oder Einstellungen, Hardware, „Force CPU“. Kein neues Bedienelement. Ein Test prüft, dass LU die genannten
Modelle wirklich anbietet und keine ihrer Dateien int8 ist.

## Vorher und nachher

Nachgestellt in der echten Oberfläche mit einem nachgebildeten ComfyUI, das mit der Fehlerzeile des Melders antwortet (Tab
Video, MiniMax H3 int8, RX 6650 XT). Die Bilder kommen aus einem unsichtbaren Browser, nicht aus einem fertigen Programm.

- vorher: `Generation failed: CUDA error: HIPBLAS_STATUS_INVALID_VALUE when calling ...` ([Bild](issue-400-bilder/vorher.png))
- nachher: `Generation failed: Your AMD card most likely cannot run this model. ...` ([Bild](issue-400-bilder/nachher.png))

## Tests

- `e2e/amd-int8-400.spec.ts` (vor dem Fix rot)
- `src/lib/__tests__/amd-int8-400.test.ts`
- je ein Fall in `vram-handoff.test.ts` (Chat) und `local-3d-comfy.test.ts` (3D). Alle drei Testdateien sind ohne die Erkennung rot.

## Für die Beweis-Session

`npx playwright test amd-int8-400 --project=chromium` im gemeinsamen Stand. Im echten Build lässt sich der Fehler ohne solche
Karte nicht auslösen.

## Was ohne die Hardware unbelegt bleibt

- Dass die genannten Modelle auf einer RX 6650 XT laufen. Belegt ist nur, dass sie kein int8 benutzen. FramePack F1 ist in LU
  mit 6 bis 8 GB angegeben, Wan 2.2 5B mit 12 GB oder mehr.
- Dass „Force CPU“ bei ihm durchläuft. ComfyUI schaltet int8 dort laut Quelltext ab, MiniMax H3 braucht aber sehr viel Speicher.
- Vorschlag: dem Melder einen Testbau geben, nur mit Davids Go.

## Davids Entscheidung: soll LU den Fehler selbst umgehen?

1. **Warten und ComfyUI anheben:** ComfyUI-PR 17919 prüft die Karte einmal und rechnet sonst ohne diesen Baustein; sobald er
   übernommen ist, hebt LU nur die Version an. Aufwand klein, Zeitpunkt offen (heute nicht übernommen).
2. **Selbst umgehen:** LU prüft die Karte beim Start von ComfyUI und schaltet int8 dort ab. Aufwand mittel, und es braucht vorher
   einen echten Lauf auf einer RX-6000-Karte; ein Nutzer mit RX 6900 XT berichtet danach von etwa 5 Stunden für 2 Sekunden Video.

Nicht mit #398 (Laufzeitwahl) vermischt.

## Antwortentwurf (nur mit Davids Go)

> thanks for digging into this, the links helped. you are right, the cause is not in lu. those models are saved as int8, and the amd software has no int8 support for the rx 6000 cards, so every int8 model stops at the first step.
>
> what i can do now is stop showing you that cryptic line. from 4.0.0 on lu says what the problem is and what you can use instead. on your 8 gb card i would try framepack f1 in animate, it does not use int8. i do not own this card, so i have not tested it there.
>
> please do not run commands from comments under the linked issues, one of them is malware.
>
> could you tell me your lu version, and if you set hsa override gfx version yourself?
