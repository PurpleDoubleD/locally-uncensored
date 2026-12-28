# Issue 381: häufige Halluzinationen ab etwa 7K Kontext

Melder: Ducky-94, Windows 11, RTX 4080, LU Engine, Kontextfenster auf 64K gestellt.
Zweig: `fix-400-issue-381`, Basis `kandidat/319`.

## Ursache

1. Das Feld „Context window“ in den Einstellungen galt nur für Ollama. Die LU Engine nahm im normalen Chat ihre eigene Größe, auf einer knappen Karte 8K. Ab etwa 5 bis 7K Tokens ließ LU ältere Nachrichten weg, und das Modell riet.
2. Der Fix aus #383 allein hätte dem Melder nicht geholfen. Die Engine bleibt von selbst nur dann bei 8K, wenn 16K nicht mehr ganz auf die Karte passen. #383 kürzte eine gewählte Größe auf das, was ganz passt, also wieder auf 8K.
3. Nach einem Neustart der App zeigte der Zähler die gewählte Größe, auch wenn die Engine kleiner lief (64K statt 16K). Das Laden beim App-Start meldete sich nicht beim Zähler.

Ohne Fix hebt eine Nachricht, die LU mit Werkzeugen losschickt, die Engine nebenbei auf 64K. Der Fehler trifft deshalb reine Gespräche, und er wirkt zufällig.

## Änderung

- #383 (`a7fe0f585`) ist unverändert eingemergt: ein Fenster für Ollama und LU Engine, der Zähler zeigt, was läuft.
- `vram_plan.rs`: Auf einer Grafikkarte wird eine gewählte Größe höchstens bis 32K gekürzt. Passt auch das nicht ganz, bleibt die gewählte Größe, und ein Teil des Modells läuft auf dem Prozessor. Den Hinweis mit den Knöpfen dafür gab es schon. Ein Mac kann nicht aufteilen und nimmt weiter die größte passende Größe.
- `api/engine.ts`: Jeder Start und jeder Wechsel meldet sich beim Zähler.
- Texte in Einstellungen (englisch, italienisch), Einstellungskatalog und CHANGELOG angepasst.
- `engine.rs`: nur die Zeilen aus #383, dazu ein Test auf den Stand vor #383 zurückgestellt.

## Schritte vorher und nachher

Zwei Mac-Test-Apps mit eigener Kennung, LU Engine aus der installierten App, Qwen3.5 9B Q4_K_M. Die Kartengröße war über eine Umgebungsvariable vorgegeben (nur im Testbau, nicht im PR). Es lief also keine echte NVIDIA-Karte.
Ablauf: Fenster 64K, zweite Nachricht „My sister is called Koralle and she is 74 years old“, 20 Fülltexte, dann die Frage nach Name und Alter.

| | vorher (`kandidat/319`) | nachher |
|---|---|---|
| Vorgabe | Karte mit 7600 MiB frei | dieselbe |
| Engine-Log | `--ctx-size 8192 -ngl 999` | `--ctx-size 65536 -ngl 17` |
| Zähler am Ende | 5.4K/8K | 21.2K/64K |
| weggelassen | 32 Nachrichten | keine |
| Antwort | „OK.“ | „Yes. Your sister is Koralle, and she is 74 years old.“ |
| Dauer je Fülltext | 9 bis 12 s | 11 bis 17 s |

Achtung beim Nachstellen: Die allererste Nachricht behält LU immer. Das Detail muss in die zweite.

Passt nicht:

| Vorgabe | läuft mit | Text im Kontextmenü |
|---|---|---|
| Karte 9000 MiB | 32K, ganz auf der Karte | 64K does not fit in graphics memory next to this model, so it runs with 32K. |
| Karte 7600 MiB | 64K, 16 von 32 Schichten auf der Karte | With 64K context, 16 of 32 layers fit on the graphics card; the rest run on the processor, which is slower. With 8K, 25 fit. |
| Mac-Budget 7050 MiB | 16K | 64K does not fit in graphics memory next to this model, so it runs with 16K. |

64K im Einstellungsfeld eingetippt: Die laufende Engine lud von 32K auf 64K neu.
Bilder und Protokolle: Notizordner der Zentrale, `issue-381/`.

## Tests

- Die Tests aus #383 gegen `kandidat/319`: 8 rot. Mit Fix grün.
- `issue_381_a_chosen_64k_never_runs_with_the_8k_the_engine_would_have_picked_anyway` (12 echte Modellköpfe, 4 bis 15 GB frei): mit #383 allein rot, jetzt grün.
- `issue-381-a-start-tells-the-counter.test.ts`: ohne Fix 2 von 4 rot, jetzt grün.
- Ganze Läufe: vitest 29.678 grün. `cargo test --lib` 4.143 grün, 1 rot (`a_cancelled_call_is_interrupted_before_it_is_killed`, LM-Studio-Installer, nicht berührt, unter voller Last; allein wiederholt grün). clippy auf dem Mac, `tsc -b` und eslint sauber.

## Aufgaben für die Beweis-Session

1. Windows mit NVIDIA, 16 GB: Fenster auf 64K, Modell wählen, das von selbst mit 8K startet. Engine-Log prüfen (`--ctx-size 65536` oder 32768), dann den Ablauf oben über 20K Tokens.
2. Dort die Geschwindigkeit messen, wenn ein Teil auf dem Prozessor läuft, und mit 8K vergleichen.
3. Altes Profil aus 3.1.9 mit 64K im Feld übernehmen: Die Engine muss 64K verlangen.
4. App neu starten: Der Zähler muss zur Engine passen.
5. Clippy auf Windows und Linux, Playwright `builtin-ctx.spec.ts`.

## Restzweifel

- Entscheidung für David: Auf einer knappen Karte zählt jetzt das Gedächtnis mehr als das Tempo. Wer 64K gewählt hatte und bisher unbemerkt mit 8K lief, kann nach dem Update langsamere Antworten bekommen.
- Der Grund steht nur im Kontextmenü und in den Einstellungen der Engine, nicht offen im Chat.
- v3.1.9 selbst lief nicht. Außer `engine.rs`, `openai-provider.ts` und `useChat.ts` sind die beteiligten Dateien dort gleich.
- Welches Modell der Melder nutzt, ist unbekannt. Dass seine Engine mit 8K lief, ist aus „ab etwa 7K“ geschlossen.
- Im Lauf mit 16K auf einem zu langen Chat wurde das automatische Zusammenfassen übersprungen („the model's summary was not usable“). Das sagt LU an, es ist nicht Teil dieses Fehlers und nicht untersucht.
- Nicht geprüft: Windows, Linux, echte Karte, LM Studio, Android-Bau, Playwright.

## Verhältnis zu #383 und #388

- **#383** (eigener): vollständig enthalten, derselbe Commit. Wird dieser PR gemergt, ist #383 erledigt.
- **#388** (fremd, thetalog): nur gelesen, nichts übernommen oder ausgeführt. Er bringt die Kürzung aus #383 noch einmal mit, in der alten Fassung ohne die Grenze bei 32K. Bei einem Merge muss in `vram_plan.rs` die Fassung von hier bleiben, sonst ist #381 für knappe Karten wieder offen. Neu darin ist der Neustart der Engine nach „Compute error.“; der ist hier nicht enthalten.

## Antwortentwurf (nicht gepostet)

> hey, thanks again for the report and for telling me which engine you use. you were right, the 64k you set never reached the lu engine. it ran with a much smaller window, so older messages dropped out of the chat and the model started guessing.
>
> in the next version the lu engine uses the window you set, and the counter next to the message box shows what is really running. if 64k is too much for your graphics card next to the model, it either runs with 32k or moves a part of the model to the processor, which is slower. click the counter and it tells you which one it is, so you can pick a smaller size if you want more speed.
>
> i tested it with a chat of more than 20k and it still knew what i said at the start. i will write here when the version is out.
