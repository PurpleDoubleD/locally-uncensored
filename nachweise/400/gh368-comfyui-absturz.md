# GH #368: ComfyUI stürzt auf einer 6-GB-Karte ab, die Behebung

Stand 30.12.2026, Zweig `fix-400-comfy-crash-368`, baut auf PR 432 auf (dort: Grund nennen, Neustart, comfyui.log).
Nichts davon lief auf einer NVIDIA-Karte oder unter Windows.

## Ursache
**Sehr wahrscheinlich, nicht auf dem Rechner des Melders bewiesen.** ComfyUI schaltet mit „Dynamic VRAM“ einen „model compiler“ ein. Der zeichnet jede Speicheranforderung in der Bibliothek comfy-aimdo auf. LU 3.1.9 pinnt ComfyUI 0.46.0, das verlangt comfy-aimdo 0.6.0.

- Reicht der Grafikspeicher in dieser Aufzeichnung nicht, endet der ganze Prozess. In v0.6.0 gelesen (`src/malloc-graph.c`): `malloc_graph_alloc` setzt `failed`, danach gibt `malloc_graph_free` für die eigenen Zeiger `false` zurück, und `pyt-cu-plug-alloc-async.c` reicht sie an das echte `cuMemFreeAsync`. torch wirft daraufhin aus einem Destruktor: Prozessende statt „out of memory“. Gemeldet mit Nachbau: comfy-aimdo#153, offen.
- Unter Windows läuft beim Abbau großer Aufzeichnungen der Stapel über, der nächste Lauf stirbt mit 0xC0000005: comfy-aimdo#125 und #138. #138 ist genau ComfyUI 0.46.0 mit aimdo 0.6.0.
- Qwen-Image 2.1, das Bearbeiten-Modell in LU, rechnet in dieser Aufzeichnung (`comfy/ldm/qwen_image21/model.py`, `malloc_graph_begin`).
- Es passt zur Meldung: kleine Karte, nur mancher Lauf, kein Traceback, auf dem anderen Rechner nie.

Ein neuerer Pin hilft nicht sicher: Laut #153 ist die Stelle auch in 0.6.2 und master unverändert.

## Geprüfte andere Vermutungen
| Vermutung | Befund |
|---|---|
| `--lowvram` fehlt | Wirkt laut `cli_args.py` nicht, solange Dynamic VRAM an ist |
| Port, Adresse | Verworfen: LU erreicht ComfyUI bis zum Absturz, danach lehnt der Port ab |
| Python oder Pakete | Unwahrscheinlich: jeder zweite Lauf geht |
| Virenscanner | Nicht zu belegen und nicht zu widerlegen |
| Arbeitsspeicher voll | Mit 64 GB unwahrscheinlich, Stufe 2 deckt es mit ab |

## Was LU jetzt macht
1. Karten unter 14 GB starten ComfyUI mit `--disable-comfy-compiler`. Eine volle Karte ist dann ein normaler Fehler, ComfyUI läuft weiter.
2. Stürzt ComfyUI in einem Lauf trotzdem ab, auf jeder Karte, startet es eine Stufe vorsichtiger: erst ohne Compiler, dann zusätzlich mit `--disable-dynamic-vram --disable-pinned-memory` und ohne LUs eigene Beschleunigung. Bei vollem Arbeitsspeicher gleich die letzte Stufe. LU merkt sich die Stufe für diese ComfyUI-Version, eine neue beginnt von vorn.
3. Derselbe Lauf geht danach von selbst noch einmal los, höchstens dreimal insgesamt.
4. LU gibt nur Schalter mit, die in der `cli_args.py` dieses ComfyUI stehen.
5. Windows-Code 3 (`abort()`) zählt jetzt als Absturz. So endet der Fall aus #153, vorher hieß er nur „closed“.

Kosten: In #138 gemessen 0,4 % je Schritt, auf einer 16-GB-Karte mit einem Videomodell. Für kleine Karten und LUs Bildmodelle nicht gemessen.

## „Could not load the image … upload/image“
Eigener Fehler, ausgelöst durch den Absturz. Der Upload läuft vor der Stelle, die ComfyUI wieder startet. War es weg, scheiterte jedes weitere Bild sofort, bis die Liste nach drei gleichen Fehlern aufhörte. Die Zahlen passen: 1 Bild stürzt ab, 3 scheitern am Upload, 2 bleiben übrig.
Jetzt startet der Upload ComfyUI selbst oder wartet auf den laufenden Start und schickt das Bild dann noch einmal. Das gilt auch für ein hineingezogenes Bild. Eine echte Antwort von ComfyUI (etwa HTTP 400) bleibt, wie sie ist.

## Tests
- Rust: 4154 grün, 0 rot. clippy für Mac und das Ziel Windows sauber, Windows nur geprüft, nicht ausgeführt.
- Ohne die Behebung rot: 1 Rust-Test mit echten Prozessen, 4 Upload-Tests, 2 Tests der Wiederholung.
- TypeScript und Oberfläche: Zahlen im PR.

## Nur mit einer 6-GB-NVIDIA-Karte unter Windows zu sehen
1. Qwen-Image 2.1, sechs Bilder in der Liste, 3.1.9 gegen diesen Stand. Erwartet: 3.1.9 stürzt ab, hier kommen alle Bilder oder ein sauberer Speicherfehler.
2. `comfyui.log`: In der Startzeile steht `--disable-comfy-compiler`.
3. Dauer je Bild mit und ohne den Schalter.
4. Stufe 2: Python während eines Laufs hart abstürzen lassen. Der Task-Manager genügt nicht, er meldet Code 1.
5. Bild hineinziehen, während ComfyUI aus ist.
Eine größere Karte, auf der ein anderes Programm den Speicher füllt, kann Punkt 1 ersatzweise zeigen.

## Was vom Melder fehlt (nicht gesendet)
> which model do you use for the edit? and could you open windows event viewer, windows logs, application, and look for an error with python.exe from the time of the crash? the lines "faulting module name" and "exception code" would tell us if this is the crash we fixed.

Steht dort `aimdo.dll`, `c10_cuda.dll` oder `ucrtbase.dll`, spricht das für diese Ursache. In 3.1.9 gibt es noch kein comfyui.log.
