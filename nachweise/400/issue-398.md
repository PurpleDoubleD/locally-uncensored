# Nachweis zu Issue #398: Absturz mit 0xC0000005 auf einer RX 7600

Stand: 27.12.2026, Zweig `fix-400-issue-398`, Basis `kandidat/319` (60adbc840).
Ergebnis: Der Rückfall auf den Prozessor lässt die Grafikkarte jetzt wirklich zu, für den Chat und für die Embeddings. **Auf einer RX 7600 ist das nicht geprüft.** Die Wahl der Laufzeit (Vulkan oder ROCm) ist ein Wunsch und nicht gebaut.

## Ursache

Stürzte die LU Engine mit der Karte ab, startete LU sie mit 0 Schichten auf der Karte neu. Die Engine öffnete die Karte aber trotzdem, nur auf dem Mac sagte LU ihr ausdrücklich „keine Karte“. Beim Melder starb deshalb auch jeder Versuch ohne Karte (6 von 6 in seinem Log, Fassung 3.1.8).

Drei weitere Lücken:

- Die Embeddings (Suche in Dokumenten) hatten gar keinen zweiten Versuch. LU wartete nach dem Absturz bis zum Zeitlimit, mindestens 60 Sekunden.
- Stand „GPU Layers“ schon auf 0, wiederholte LU nur denselben Start.
- Gab die Engine dem Bild-Teil die Schuld und starb auch ohne ihn, war Schluss, ohne Versuch ohne Karte.

## Was geändert wurde

- `src-tauri/src/commands/engine.rs`: Der Versuch ohne Karte sendet auf jedem System `--device none`. Er kommt nach jedem Absturz beim Start, außer wenn Port, Slot-Ordner oder ein unbekannter Prozessorbefehl die Ursache war. Die Embeddings bekommen denselben zweiten Versuch und merken einen Absturz sofort.
- `src-tauri/src/state.rs`: ein Zähler, damit ein gewolltes Beenden der Embeddings nicht als Absturz gilt.
- `src-tauri/examples/fake_engine.rs`, `test_support.rs`: nachgebildete Engine für die Tests, nicht Teil der App.

Der Satz für den Nutzer war schon da und erscheint jetzt auch in diesen Fällen: „Running on the CPU. The GPU start failed; see the log file in Settings > Troubleshoot.“ Er steht auf der Models-Seite. Im Chat zeigt ein Punkt am Modellwähler ihn an, der Satz selbst steht im Menü. Für die Embeddings gibt es keine Anzeige, nur einen Eintrag im Log.

## Gemessen an der echten Engine

Mac, dieselbe Engine-Fassung wie beim Melder (1579b02), Qwen3.5 9B mit Bild-Teil:

| Start | Karte für die Berechnung geöffnet | Bild-Teil gerechnet auf |
|---|---|---|
| `-ngl 0` (bisher unter Windows und Linux) | dreimal | der Karte |
| `-ngl 0 --device none` (jetzt überall) | nie | dem Prozessor |

Der Embeddings-Modus lief ohne Karte ebenfalls und lieferte einen Vektor. Beide Starts listen die Karte beim Hochfahren weiter auf. Beim Melder ging dieses Auflisten gut, der Absturz kam erst beim Laden des Modells.

## Tests

In `src-tauri/src/commands/engine.rs`, mit einem echten Prozess, der beim Öffnen der Karte stirbt. Unter Windows ist das ein echter Zugriffsfehler mit 0xC0000005, auf Mac und Linux der Endcode 139.

- `a_card_that_crashes_the_engine_leaves_the_processor_attempt_alive`
- `a_dead_first_attempt_is_followed_by_one_without_the_card`
- `embeddings_that_die_on_the_card_run_on_the_processor`
- `the_processor_only_attempt_opens_no_graphics_card`
- `embeddings_stopped_while_they_load_do_not_come_back` (Gegenprobe: gestoppt bleibt gestoppt)

Mit dem bisherigen Verhalten von Windows sind die ersten vier rot, mit dem Fix grün. Gelaufen auf dem Mac. Die ganze Rust-Reihe: 4.145 grün, 1 rot. Der rote Test (`a_cancelled_call_is_interrupted_before_it_is_killed`, LM Studio) fällt auf dem unveränderten Kandidaten genauso durch und ist einzeln grün. Clippy ist auf dem Mac sauber und auch mit dem Ziel Windows samt Tests; dort wurde nur geprüft, nichts ausgeführt. Der Android-Check ist sauber. Linux wurde nicht geprüft. Von den TypeScript-Tests liefen die 13 Dateien, die diese Rust-Dateien mitlesen (158 grün). Die 14., `build-llama-script.test.ts`, hing auf dem ausgelasteten Mac; ihre drei Textstellen in `engine.rs` stehen unverändert da.

## Schritte zum Nachstellen

`cd src-tauri && cargo build --examples && cargo test --lib commands::engine::`

## Was die Windows-Session auf purple (NVIDIA) prüfen kann

1. Die Tests oben unter Windows. Erst dort endet der nachgebildete Prozess wirklich mit 0xC0000005.
2. Mit der echten Engine: `lu-llama-server.exe -m <Modell> --mmproj <Bild-Teil> -ngl 0 --device none -lv 4`. Im Log darf kein Puffer auf `Vulkan0` stehen, der Bild-Teil muss den Prozessor nennen, und eine Antwort muss kommen. Zum Vergleich einmal ohne `--device none`.
3. In einem Testbau die Engine-Datei durch `fake_engine.exe` ersetzen, ein Modell starten: LU muss nach dem Absturz weiterlaufen und auf der Models-Seite den Satz oben zeigen.
4. Ein normaler Start mit Karte: weiter auf der Karte, kein Hinweis.

## Was ohne RX 7600 unbelegt bleibt

- Ob der Absturz wirklich am Vulkan-Weg liegt. Dafür spricht, dass Chat und Embeddings an derselben Stelle sterben, bewiesen ist es nicht.
- Falls der Fehler im Prozessor-Teil der Engine steckt (Ryzen 7600X), hilft auch dieser Fix nicht. Dann stirbt der Versuch ohne Karte weiter, und das Log zeigt es eindeutig.
- Ob schon das bloße Laden des Vulkan-Teils auf anderen Rechnern abstürzt. Das verhindert `--device none` nicht.
- LU versucht bei jedem Start erst die Karte. Betroffene warten also jedes Mal ein paar Sekunden länger.
- Mit dem Fix läuft die RX 7600 im besten Fall auf dem Prozessor, also langsamer. Die Karte selbst wird damit nicht nutzbar.

Vorschlag: Testbau an den Melder, nur mit Davids Go.

## Wunsch: Laufzeit wählen (nicht gebaut)

LU liefert für Windows nur Vulkan und das NVIDIA-Paket, eine ROCm-Fassung der Engine müssten wir selbst bauen, ausliefern (vermutlich mehrere GB) und bei jedem Engine-Update pflegen. Der Aufwand ist groß, und zum Prüfen fehlt uns eine AMD-Karte; ein kleiner Schalter „nur Prozessor“ wäre dagegen schnell gebaut.

## Berührung mit anderen PRs

- **#429 (Kontextfenster):** ändert `engine.rs` an drei anderen Stellen. Beide lassen sich ohne Konflikt zusammenführen. Zusammengeführt gebaut: 4.147 Tests grün, derselbe eine rot.
- **#420 und #428:** kein Konflikt.

## Antwortentwurf für das Issue (nicht gesendet)

> thanks for the report and the log, that helped a lot. when the engine crashes on the card, lu starts it again on the processor. but on windows that second start still opened the card, so it crashed too. the search in documents had no second start at all.
>
> in 4.0.0 the second start leaves the card alone, for the chat and for documents. i do not have an rx 7600 here, so i could only test it with a stand in that crashes the same way. it would help me a lot if you tell me how it goes on your card. it will be slower on the processor, but it should not leave you with nothing.
>
> a choice between vulkan and rocm would need its own build of the engine for amd cards. that is a big step and not planned right now. which amd driver version are you on?
