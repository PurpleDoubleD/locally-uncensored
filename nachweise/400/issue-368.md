# Nachweis zu Issue #368: ComfyUI stürzt auf einem Rechner ab

Stand: 28.12.2026, Zweig `fix-400-issue-368`, Basis `kandidat/319` (60adbc840).

- Der Kandidat nennt die Art des Endes, startet ComfyUI höchstens zweimal in zehn Minuten neu und schreibt `comfyui.log`. Das ist belegt.
- Drei Lücken darin sind in diesem Zweig geschlossen. Die Rust-Tests dazu liefen am 28.12. auf dem Mac: ohne die Änderung rot, mit ihr grün.
- Warum ComfyUI auf dem Rechner des Melders abstürzt, ist weiter unbekannt. Deshalb „Refs“ und nicht „Fixes“.

## Was der Melder schreibt

Windows 11, RTX 3000 mit 6 GB, 64 GB RAM. Etwa jeder zweite Bild-Lauf mit hineingezogenem Bild beendet ComfyUI, egal mit welchem Prompt. LU sagt nur „ComfyUI stopped responding during generation“ und startet es nicht neu. Auf einem zweiten Rechner geht alles. Ein Modell oder eine Ausgabe von ComfyUI nennt er nicht.

## Verhalten vorher und jetzt

Oberfläche im unsichtbaren Browser, ComfyUI nachgebildet: Es nimmt jeden Lauf an und verschwindet nach 1,5 s.

| | v3.1.9 | Kandidat |
|---|---|---|
| Grafikspeicher | „ComfyUI stopped responding during generation“ | „ComfyUI ran out of graphics memory and closed. LU is starting it again.“ |
| Absturzcode | derselbe Satz | „ComfyUI crashed (error 0xC0000005). LU is starting it again.“ |
| Arbeitsspeicher, drittes Ende | derselbe Satz | „ComfyUI ran out of memory and closed. It has now closed three times within ten minutes, so LU leaves it off for now. Create starts it again.“ |
| Hart beendet (Linux) | derselbe Satz | „The system closed ComfyUI, most often because memory ran out.“ |
| Neustart | erst beim nächsten Create | sofort, höchstens zweimal in zehn Minuten |
| Lauf wiederholt | nein | nein, mit Absicht: er würde wahrscheinlich wieder abstürzen |

Die Zeile „Hart beendet“ belegt der Test in `comfy-crash.test.ts`, die anderen der Browsertest. In v3.1.9 lief nur das erste Ende. Der Satz steht dort fest im Code und fragt nicht nach dem Grund.

![Meldungen](issue-368.png)

`comfyui.log` gibt es in v3.1.9 nicht. Dort ging die Ausgabe des ComfyUI, das mit LU startet, nur auf eine Konsole, die die fertige App nicht hat.

## Drei Lücken, in diesem Zweig geschlossen

1. **Ein Zeichen in fremder Kodierung beendete das Mitlesen.** Treiber und Windows-Teile schreiben zum Beispiel deutsche Umlaute nicht in UTF-8. Ab da fehlte alles im Log, auch der Grund des Absturzes, und ComfyUI schrieb in ein geschlossenes Rohr. LU liest jetzt weiter und ersetzt nur das Zeichen (`process.rs`, `drain_comfy_output`).
2. **Nur sieben Absturzcodes waren bekannt.** Bei jedem anderen, etwa 0xC0000006 (Modelldatei nicht lesbar), hieß es „closed during the run“ ohne Code. Jetzt zählt jeder Fehlercode von Windows als Absturz und wird genannt. Ausnahme ist das Schließen des Konsolenfensters (`comfy_exit.rs`).
3. **Zwei Meldungen zum Arbeitsspeicher wurden nicht erkannt:** die Auslagerungsdatei in einer anderen Sprache („os error 1455“) und „can't allocate memory“ unter Linux.

Lücke 1 und 2 können auch den Melder treffen: Ohne sie wäre sein Log womöglich genau an der wichtigen Stelle abgebrochen.

## Tests

| Was | Ergebnis |
|---|---|
| `e2e/comfyui-crash-says-why.spec.ts` (neu): drei Enden, zwei Neustarts, dann Schluss, Create startet wieder | v3.1.9 rot, Kandidat grün |
| 8 vitest-Dateien, die Meldungen und diesen Rust-Code lesen | 117 grün |
| Rust-Reihe auf dem unveränderten Kandidaten (27.12., für #398) | 4141 grün, 1 rot (LM Studio, fremd). Enthält `comfy_crash_tests` mit echten Prozessen: Grafikspeicher, Signal 11, Stop, zwei Neustarts, Log |
| `tsc -b`, eslint der neuen Datei | grün |
| Neue Rust-Tests (unten) auf dem alten Code | 3 rot, wie erwartet |
| `cargo test --lib comfy_` mit der Änderung | 180 grün |
| ganze Rust-Reihe mit der Änderung | 4146 grün, 0 rot |
| clippy für Mac und für das Ziel Windows, mit Tests, `-D warnings` | sauber. Windows nur geprüft, nicht ausgeführt |

Der Browsertest bekommt die Antworten des Rust-Teils vorgegeben. Er belegt die Oberfläche, nicht die Erkennung.

## Neue Rust-Tests

Zum Nachstellen: `cd src-tauri && cargo test --lib comfy_`

Ohne die Änderung rot, mit ihr grün:

- `a_line_that_is_not_utf8_does_not_end_the_log`
- `every_windows_fault_code_is_a_crash_and_a_closed_console_is_not`
- `the_page_file_in_another_language_and_the_allocator_on_linux_are_the_computer`

Dazu `a_comfyui_that_dies_in_every_run_is_named_started_twice_and_left_off`. Er lässt für alle vier Arten je drei echte Prozesse sterben und prüft Meldung, zwei Neustarts, dann Schluss, und das Log. Er ist auch auf dem alten Code grün und belegt damit das Verhalten des Kandidaten.

Nicht gelaufen: die Tests unter Windows und Linux.

## Aufgaben für die Windows- und Beweis-Session

1. `cargo test --lib comfy_` unter Windows. Die Tests mit echten Prozessen laufen dort nicht, die übrigen schon.
2. ComfyUI von LU starten lassen, ein Bild beginnen und währenddessen den Python-Prozess im Task-Manager beenden. Erwartet: „ComfyUI closed during the run. LU is starting it again.“ Windows meldet dabei nur Code 1, LU kann den Eingriff von außen also nicht erkennen.
3. Noch zweimal innerhalb von zehn Minuten. Erwartet: Beim dritten Mal bleibt es aus, Create startet es wieder.
4. Settings, General, Troubleshoot: `comfyui.log` ist da und enthält die Ausgabe, drei Zeilen „ended on its own“ und zwei Zeilen „Starting ComfyUI again“.
5. Wenn möglich ein echter Mangel an Grafikspeicher. Meist fängt ComfyUI ihn selbst ab und läuft weiter. Dann erscheint die Meldung von ComfyUI, nicht diese.

## Was ohne den Rechner des Melders unbelegt bleibt

- Die Ursache. Zu wenig Grafikspeicher auf der 6-GB-Karte ist eine Vermutung. Er nennt weder Modell noch Code.
- Ob das neue Log bei ihm einen Grund zeigt. Bei einem harten Absturz kann ComfyUI enden, ohne etwas zu schreiben. Dann bleibt der Code.
- Ob es nach dem Neustart besser läuft. LU behebt den Absturz nicht, es benennt ihn und fängt ihn auf.

## Folgefragen des Melders, aus dem Code beantwortet

**Desktop-Oberfläche oder nur der Kern?** Der Kern. LU holt ComfyUI 0.46.0 aus dem offiziellen Repo (`install/comfy_pin.rs`) und startet dessen `main.py` (`process.rs`). Die Desktop-App bringt LU nicht mit. Die Bedienseite gehört zum Kern (`comfyui-frontend-package` in dessen `requirements.txt`) und ist im Browser unter `http://localhost:8188` erreichbar, solange ComfyUI läuft und der Port nicht geändert ist. Hat der Nutzer schon ein eigenes ComfyUI, kann LU dieses benutzen.

**Gibt es ein eigenes Log?** Ab 4.0.0: `comfyui.log`, unter Settings, General, Troubleshoot. Höchstens 5 MB, dazu eine ältere Datei. Das gilt nur für ein ComfyUI, das LU gestartet hat. In 3.1.9 gibt es keine Datei.

## Nicht geändert

Stirbt ComfyUI bei einem Bild aus dem Chat, sagt der Chat das mit der letzten Fehlerzeile, startet ComfyUI aber nicht selbst neu. Die Antwort verweist auf den Create-Tab. Der Melder war in Create.

## Antwortentwurf für das Issue (nicht gesendet)

> thanks for the report. you were right, lu did not tell you why comfyui closed and did not start it again.
>
> in 4.0.0 lu says how it ended, for example that the graphics memory ran out, and starts it again on its own. if it closes three times within ten minutes, lu leaves it off until you press create.
>
> to your question: lu sets up the comfyui core, not the desktop app. its own page opens in your browser at localhost:8188 while comfyui is running. from 4.0.0 on there is also a log with everything comfyui prints. you find it under settings, general, troubleshoot.
>
> i do not know yet why it closes on that computer. with 6 gb it may be the graphics memory, but that is a guess. after the update, could you send me the message lu shows and the last part of that log? please look through it first, your windows user name can be in there. and which model did you use?
