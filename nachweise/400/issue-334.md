# Nachweis zu Issue #334: Code-Tab friert ein, Loop-Wächter schweigt, Kleinpunkte

Stand: 27.12.2026, Zweig `fix-400-issue-334`, Basis `kandidat/319` (60adbc840).
Ergebnis: Beide Hauptfehler und der Export sind seit v3.1.7 behoben und jetzt echt nachgewiesen. Neu in diesem Zweig: Ein langer Codeblock macht das Fenster beim Schreiben nicht mehr zäh (Rest des ersten Fehlers), und die Größenanzeige stimmt.

## Alle Punkte des Issues

| Punkt | v3.1.6 (Fassung des Melders) | v3.1.9 | Kandidat | mit diesem Zweig |
|---|---|---|---|---|
| Fenster friert bei langem Zug ein | ja, nach rund 30 s keine Antwort mehr | nein, längste Bildpause 82 ms | nein, 67 ms | nein, siehe nächste Zeile (schwererer Fall) |
| derselbe Zug mit aufgeklapptem Denkblock | nicht gemessen | nicht als ganzer Zug gelaufen | zäh: gut zwei Minuten lang nur 8 bis 16 Bilder pro Sekunde | flüssig bei doppeltem Tempo, rund 60 Bilder pro Sekunde, eine einzelne Pause von 267 ms |
| Codeblock wächst auf 30.000 Zeichen, mittlere Bildpause am Ende: Denkblock / Antwort | nicht gemessen | 218 / 282 ms | 184 ms / nicht gemessen | 17 / 18 ms |
| nach dem langen Zug geht es weiter | nein | ja, Datei geschrieben, nächste Anfrage kam | ja | ja |
| Wächter bei gleichem Befehl und gleicher Ausgabe | schweigt, alle 20 Runden liefen | Hinweis, dann Stopp in Runde 5 | nicht einzeln gelaufen, Wächter-Code gleich v3.1.9 | Hinweis, dann Stopp in Runde 5 |
| Export im Benchmark | nichts passiert | Speichern-Dialog | nicht einzeln gelaufen | Speichern-Dialog |
| „Preparing to write“ zeigt zu viel | nicht gemessen | 30 kB bei einer Datei von 24,7 kB | gleicher Code wie v3.1.9 | 24 kB |
| Einträge in Settings, Agent doppelt | nicht nachstellbar, 12 Einträge je einmal | nicht einzeln gelaufen, Liste unverändert | je einmal, auch nach vier Klickrunden | wie Kandidat |
| Persona im neuen Chat gemerkt, Standard je Ordner | aus | aus | aus | nicht gebaut, das ist ein Wunsch |

## Ursachen in Kürze

- **Einfrieren:** Jedes Denk-Token ließ den ganzen Gedanken neu als Text mit Codefarben zeichnen, das wurde mit der Länge immer teurer. Behoben in `7af7c9cc2` (v3.1.7) und für den aufgeklappten Block in `31e4691e0` (v3.1.8).
- **Zäher Codeblock (neu gefunden):** Ein Codeblock, der Zeile für Zeile entsteht, wurde bei jedem Token von vorn eingefärbt. Das trifft den offenen Denkblock und normale Antworten in Chat und Code.
- **Wächter:** Er kannte nur exakt gleiche Aufrufe, Fehler und Lesezugriffe, aber keinen Befehl, der immer dasselbe ausgibt. Behoben in `7af7c9cc2`, `src/lib/agent-loop-guard.ts`.
- **Export:** Der Mac ignoriert den Browser-Download in der App. Seit `7af7c9cc2` öffnet sich der Speichern-Dialog.
- **Größe:** Gezählt wurde der Aufruf, wie er übertragen wird, mit einem Schutzzeichen vor jedem Anführungszeichen und Zeilenumbruch.

## Was in diesem Zweig geändert wurde

- `src/components/chat/CodeBlock.tsx`, `src/lib/code-pieces.ts` (neu): Solange ein Block über 4.000 Zeichen wächst, wird er in Stücken zu 40 Zeilen eingefärbt, und nur das letzte Stück wird neu gemacht. Eine Sekunde nach dem letzten Zeichen wird er einmal ganz eingefärbt, wie bisher. `src/types/react-syntax-highlighter.d.ts` kennt dafür zwei weitere Angaben der vorhandenen Bibliothek.
- `src/api/providers/args-size.ts` (neu): zählt die Zeichen, die das Werkzeug wirklich bekommt.
- `src/api/providers/openai-provider.ts`, `anthropic-provider.ts`, `types.ts`: nutzen diese Zählung.

Keine Überschneidung mit PR #420 (Issue #275): Dort sind `useAgentChat.ts`, `useCodex.ts` und die Kompaktierung geändert, hier die Anbieter-Dateien und der Codeblock. Die Reihenfolge beim Zusammenführen ist egal.

## Wie gemessen wurde

Mac mit macOS 26.3.1, drei Testbauten mit eigenem Profil, Code-Tab, Bypass, Think = High, Modell Qwen3.5 9B an einem externen llama.cpp-Server.

- **Langer Zug:** Das Modell bekam eine Aufgabe wie die des Melders, der Datenstrom wurde mitgeschnitten. Sein Gedanke war 6.160 Tokens lang. Für die Länge des Melders wurde er wiederholt bis 16.500 Tokens und mit 60 Tokens pro Sekunde in alle drei Fassungen gleichzeitig eingespielt. Alle 4 Sekunden wurde das Fenster abgefragt.
- **Offener Denkblock:** Lauf auf dem Kandidaten mit 60 Tokens pro Sekunde (Block nach rund 100 s geöffnet), mit Fix mit 120 Tokens pro Sekunde (von Anfang an offen).
- **Wachsender Codeblock:** derselbe Code in rund 14 Sekunden in die Oberfläche eingespielt, ohne Server.
- **Wiederholung, eingespielt:** Der Befehl startet einen „Server“ neu, die Prozessnummer wechselt, die Ausgabe bleibt gleich, davor steht jedes Mal ein anderer Satz. Die Befehle liefen wirklich, die Antworten des Modells waren vorgegeben.
- **Wiederholung, echtes Modell (nur v3.1.9):** Der Hinweis des Wächters kam an, danach änderte das Modell seinen Weg. Der Lauf endete nach 98 Sekunden und 23 Aufrufen, ohne Stopp. Es hat dabei geschummelt und die Ausgabe selbst auf „ready“ gesetzt.

## Warum steht Code im Denkblock? (Frage von David)

Das Modell schreibt ihn wirklich beim Denken, LU ordnet ihn richtig zu. Geprüft mit Qwen3.5 9B an llama.cpp:

- **Aufgabe mit der Bitte, den Code erst im Denken zu entwerfen:** Im Rohstrom steht der Codeblock vor `</think>`. Der Text bis dahin ist Zeichen für Zeichen der Denktext, den LU ausgibt. Nichts von der Antwort landet im Denkblock.
- **Neutrale Aufgabe:** 480 Zeichen Gedanke ohne Code, dann direkt die Datei.
- **Übernahme:** Keine. Das Modell schrieb den Code nach dem Denken noch einmal in den Werkzeugaufruf, im Test exakt gleich (1.956 Zeichen), also doppelte Zeit.
- **Grenze:** LU begrenzt das Denken standardmäßig nicht. Bei der LU Engine geht es über „Think budget“ oder die Stufen Low (1.024) und Medium (4.096), High hat keine Grenze. An einen fremden llama.cpp-Server schickt LU keine Denkgrenze, dort gilt nur die Gesamtlänge der Antwort.

Der eingespielte lange Zug in diesem Nachweis enthielt die Bitte um Code im Denken und war auf 16.500 Tokens verlängert. Er zeigt also nicht, wie oft das im Alltag vorkommt. Der Melder beschreibt es bei seinem Modell mit Think = High ebenfalls.

Möglich, aber nicht gebaut und nicht getestet: im Code-Tab den Hinweis mitgeben, im Denken nur zu planen und Code gleich mit dem Werkzeug zu schreiben, und für die LU Engine eine Standardgrenze setzen.

## Schritte zum Nachstellen

1. `llama-server` extern starten, in LU als OpenAI-kompatiblen Anbieter eintragen, Code-Tab, leerer Ordner, Bypass, Think = High.
2. Eine große Aufgabe stellen: HTTP-Dienst in Python, nur Standardbibliothek, rund 700 Zeilen, vorher alles durchdenken lassen.
3. Während des Denkens scrollen, tippen, den Denkblock auf- und zuklappen.
4. Zweiter Lauf: einen Befehl mit immer gleicher Ausgabe wiederholen lassen, bis er etwas anderes sagt.

## Tests

- Neu: `src/api/__tests__/the-size-of-a-call-is-the-size-of-the-file-334.test.ts`, 5 Fälle, ohne den Fix alle rot, mit Fix grün.
- Neu: `src/components/chat/__tests__/a-growing-code-block-stays-light-334.test.tsx`, 4 Fälle. Ohne den Fix sind die drei Fälle zum Codeblock rot, mit Fix grün.
- Vorhanden: `src/lib/__tests__/loop-guard-same-command-same-output.test.ts`, `src/components/chat/__tests__/a-long-thought-stays-light.test.tsx`, `an-open-long-thought-stays-light.test.tsx`, `e2e/code-tab-long-thought.spec.ts` (e2e hier nicht gelaufen).
- Ganze Testreihe: 29.666 grün, 127 übersprungen, 0 rot. Typprüfung und ESLint sauber.

## Was die Beweis-Session im echten Build prüfen muss

1. Ein langer Zug mit Think = High und einem Modell, das wirklich über 15.000 Tokens am Stück denkt. Den Denkblock dabei aufklappen. Fenster bleibt bedienbar, danach kommt der Werkzeugaufruf.
2. In einer normalen Antwort eine Datei mit mehreren hundert Zeilen als Codeblock schreiben lassen und dabei scrollen. Farben danach ansehen.
3. Eine Wiederholung mit gleicher Ausgabe: Stoppzeile „halted: the same command ran 5 times in a row“.
4. Benchmark, Export: Dialog öffnet sich, die gespeicherte Datei hat Inhalt. Hier wurde nur das Öffnen geprüft.
5. Eine große Datei schreiben lassen und „Preparing to write“ mit der Dateigröße vergleichen.
6. Settings, Agent: jeder Eintrag einmal. PR #382 baut diese Seite um, danach noch einmal ansehen.

## Offene Restzweifel

- **102 kB gegen 23,8 kB ist nicht ganz erklärt.** Die Schutzzeichen machen bei normalem Python-Code rund 5 % aus, bei Text mit vielen Anführungszeichen rund 25 %, nicht das Vierfache. Möglich ist, dass sein Server den Aufruf mehrfach geschickt hat oder die Datei später kürzer neu geschrieben wurde. Beides ist nur vermutet.
- Die doppelten Einträge in den Einstellungen konnte ich in keiner Fassung erzeugen. Ein Bild des Melders würde helfen.
- Sein Modell (Qwen4 35B mit MTP) und sein Mac (M1 Max) standen nicht zur Verfügung. Ein M1 Max ist langsamer als der hier benutzte M5 Pro.
- Während ein langer Codeblock wächst, kann ein mehrzeiliger Text oder Kommentar kurz falsch gefärbt sein. Eine Sekunde nach dem Ende stimmt es.
- Der Wächter erkennt Wiederholungen, solange Befehl und Ausgabe fast gleich bleiben. Ein Modell, das den Befehl jedes Mal umbaut, stoppt er damit nicht.
- Persona: In jedem neuen Chat aus ist eine bewusste Entscheidung im Code, damit keine Persona ungefragt mitredet. Eine Standard-Persona wäre Davids Entscheidung und ein eigenes Issue. Mit „Fixes #334“ schließt sich dieser Wunsch sonst still mit.

## Antwortentwurf für das Issue (nicht gesendet)

> thanks for the very clear report, it made this easy to find.
>
> the freeze is fixed. i ran a long thought of the same length and speed as yours in the code tab. in 3.1.6 the window stopped after about half a minute, in 3.1.9 it stays smooth and the agent goes on to write the file. while testing i found that a long code block still made the window slow when the thinking was open. that is fixed in 4.0.0.
>
> the loop guard now also sees a command that keeps giving the same output. it tells the model after three rounds and stops the run after five. the export button in benchmark works too. all of that is in 3.1.9 already.
>
> the size next to preparing to write was counted too high. that is fixed in 4.0.0. i could not get a gap as big as yours though, so if you still see it, tell me what the line says and how big the file is.
>
> two things are open. i could not make the settings sidebar repeat its entries, a screenshot would help a lot. and personas start off in every new chat on purpose, so a default persona is a new wish. feel free to open a separate issue for it.
