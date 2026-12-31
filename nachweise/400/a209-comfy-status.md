# A209 (GH #368): Die Anzeige folgt dem echten ComfyUI

Stand 31.12.2026, Zweig `fix-400-a209-comfy-status`, baut auf PR 483 auf (darin PR 432).
Nichts davon lief unter Windows oder auf einer NVIDIA-Karte.

## Was PR 483 von den zwei neuen Kommentaren abdeckt

| Meldung | PR 483 | hier |
|---|---|---|
| Alle sechs Bilder scheitern mit „upload/image“ | ja, der Upload startet ComfyUI wieder | |
| ComfyUI ist weg, LU zeigt es als laufend | nein | ja |
| Es startet nicht von selbst | nur wenn ein Lauf danach fragt | ja, der Wächter startet es |
| Nachsehen in den Einstellungen beendet ComfyUI | nein | siehe unten |

## a) Ursache
Create fragte beim Öffnen, ob ComfyUI läuft, und behielt die Antwort. Im Leerlauf sah es alle 30 Sekunden nach, änderte dann aber nur die Hinweiszeile. Neu gestartet wurde nur, wenn ein Lauf den Absturz selbst bemerkte.

Jetzt sieht ein Wächter in Rust jedes Ende (`comfy_alive.rs`). Er meldet es sofort, startet ComfyUI nach den Regeln aus PR 483 und meldet das Ergebnis. Nicht neu gestartet wird nach Stop, nach dem dritten Ende in zehn Minuten, bei einem Start, der nie hochkam, und während Installation, Reparatur oder Update.

Dazu kam ein stiller Hänger: War ComfyUI schneller zurück als der nächste Blick, antwortete es wieder, kannte den Lauf aber nicht. Der Lauf wartete dann seine ganze Zeitgrenze ab. Bild, Video, 3D, Bild aus dem Chat und die Prompt-Hilfe von Qwen enden jetzt sofort.

## b) Beendet das Nachsehen ComfyUI?
**Das Öffnen allein nicht.** Die Seite fragt nur ab, sie startet und beendet nichts und lädt kein Modell.
- Echtes ComfyUI 0.46.0 auf dem Mac (nur Prozessor): 78 Abfragen in einem Lauf von 16 Sekunden, langsamste Antwort 4 ms, Lauf fertig, derselbe Prozess.
- comfy-aimdo 0.6.0 gelesen: Es greift in sechs Funktionen zum Belegen und Freigeben ein, nicht in die Abfrage des freien Speichers. Aufgezeichnet wird nur der rechnende Thread.

**Die Anzeige dort konnte aber dazu verleiten.** `/system_stats` wartet auf die Grafikkarte. Kam die Antwort nicht in 3 Sekunden, stand dort „Starting“ oder „Not responding“ mit den Knöpfen Start und „Repair environment“. Die Reparatur beendete den laufenden Prozess ohne Rückfrage. Ob der Melder das gedrückt hat, ist nicht bekannt.

Behoben:
- LU fragt die Warteschlange (`/prompt`), nicht die Grafikkarte. Keine Antwort in der Zeit heißt „Running, busy“.
- Die Reparatur lehnt ab, solange ComfyUI rechnet. Update sieht jetzt auch ein ComfyUI, das gerade nicht antwortet.
- Ein beschäftigtes ComfyUI aus einer früheren Sitzung bekommt keinen zweiten Prozess daneben.
- Die Abfrage wechselt während eines Laufs nicht mehr den Port (ComfyUI Desktop auf 8000).

Stop und Restart beenden einen Lauf weiterhin, das ist ihr Zweck.

## Andere lokale Backends
| Backend | Befund |
|---|---|
| LU Engine | sauber, hat schon einen Wächter und eine Abfrage alle 3 Sekunden |
| Ollama, LM Studio und andere lokale Server | Der Punkt unter Providers wurde nur beim Öffnen der Seite gesetzt. Jetzt alle 5 Sekunden |
| Diktat (Whisper) | Ein beim Laden gestorbener Prozess hieß weiter „lädt“. Behoben |
| Sprachanruf, Parakeet, Bild-Engine auf dem Mac | sauber, fragen den Prozess selbst |

Ollama und LM Studio startet LU nach einem Absturz nicht neu, das war nie so.

## Belege
- Echtes ComfyUI, mitten im Lauf mit SIGKILL beendet: nach 0,17 Sekunden bemerkt, nach 7,2 Sekunden wieder da. Test `a_real_comfyui_survives_the_settings_page_and_comes_back_after_a_kill`, nur von Hand.
- Browsertest `comfyui-end-shows-at-once.spec.ts`: vier Tests, auf PR 483 alle rot, hier grün.
- Rust: sechs neue Tests, davon fünf mit echten Prozessen. Zwei werden rot, wenn „keine Antwort“ wieder als „weg“ gilt. Den Wächter gab es vorher nicht.
- Gesamtzahlen im PR.

## Für den Beweislauf (Windows, 6-GB-NVIDIA-Karte)
1. Lauf starten, unter Settings, Pictures and video zusehen: „Running“ oder „Running, busy“, nie „Stopped“.
2. Dabei „Repair environment“: nicht zu sehen. Der Lauf geht zu Ende.
3. Python im Task-Manager beenden, einmal im Leerlauf, einmal im Lauf: Create meldet es sofort, ComfyUI kommt von selbst wieder.
4. Dreimal in zehn Minuten: beim dritten Mal bleibt es aus, Create startet es wieder.
5. Ob der Absturz selbst seltener wird, zeigt nur die Liste in `gh368-comfyui-absturz.md`.
