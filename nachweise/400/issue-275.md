# Nachweis zu Issue #275: Kompaktierung im Agent-Modus wird behalten

Stand: 27.12.2026, Zweig `claude/fix-400-issue-275-1e288b`, Basis `kandidat/319` (60adbc840).
Ergebnis: **behoben**. Der Kern war seit v3.1.4 behoben, ein Rest kam mit diesem Zweig dazu.

## Ursache

Im Agent-Modus fasst LU ältere Schritte mitten im Lauf zusammen, warf diese Zusammenfassung aber nach jedem Zug weg, und die Prüfung am Anfang des nächsten Zugs hielt den Chat für klein und speicherte nie etwas.
Seit v3.1.4 wird am Zuganfang gespeichert, die Zusammenfassung aus dem Lauf ging aber weiter verloren und wurde im nächsten Zug fast wortgleich noch einmal geschrieben.

## Was geändert wurde

Schon vorhanden (v3.1.4 bis v3.1.9): `91453bc2e`, `d1e6f45e6` (Prüfung am Zuganfang), `feca30ac5` (abgeschnittene Zusammenfassungen werden nicht genommen).

Neu in diesem Zweig:

- `src/lib/run-compact-command.ts`: `keepRunCompaction` speichert eine Zusammenfassung aus dem Lauf, wenn sie nur frühere Züge ersetzt.
- `src/lib/run-compact-midway.ts`: bietet jede gelungene Zusammenfassung zum Speichern an (`keep`).
- `src/hooks/useAgentChat.ts`, `src/hooks/useCodex.ts`: beide Schleifen nutzen das.

Nicht gespeichert wird, wie bisher, wenn die Zusammenfassung auch Schritte des laufenden Zugs enthält, wenn der Verlauf vorher schon gekürzt war oder wenn eine ältere Zusammenfassung nicht eingearbeitet werden konnte. Dann speichert der nächste Zuganfang.

## Echter Lauf, vorher und nachher

Mac, eigener Testbau mit eigenem Profil, Qwen3.5 9B über einen llama.cpp-Server mit 16K-Fenster (OpenAI-kompatibler Anbieter wie beim Melder). Je Zug liest der Agent eine Notizdatei. 16 Züge, App beenden und neu starten, danach eine Frage nach alten Codewörtern ohne neues Lesen und 3 weitere Züge.

| | Aufruf wie in 3.1.3 | `kandidat/319` (2 Läufe) | mit diesem Zweig |
|---|---|---|---|
| Zusammenfassungen geschrieben | 18 | 18 und 13 | 8 |
| davon gespeichert | 0 | 7 und 7 | 8 |
| im Lauf geschrieben und weggeworfen | 18 | 9 und 6 | 0 |
| Züge ab 15 Sekunden (von 21) | 18 | 16 und 13 | 8 |
| nach Neustart unverändert da | nichts zu finden | ja | ja |
| alte Codewörter richtig | nein, beide falsch | ja | ja |

Die Zahlen „geschrieben“ sind gezählte Anfragen am Server und enthalten Wiederholungen nach einer gescheiterten Zusammenführung. „Weggeworfen“ zählt die Vermerke im Verlauf. Die Zeiten sind nur grob vergleichbar, weil der Mac bei einem Teil der Läufe ausgelastet war.

Die Spalte „3.1.3“ ist der Kandidat mit dem alten Aufruf am Zuganfang, nicht das alte Release.

Code-Modus, gleicher Aufbau, nur mit diesem Zweig: 3 gespeichert, 0 weggeworfen, nach Neustart unverändert, alte Frage richtig.

## Schritte zum Nachstellen

1. Lokales Modell mit 16K-Fenster (zum Beispiel `llama-server -c 16384 --jinja`), Agent-Modus an, Auto-Kompaktierung auf Standard.
2. Rund 20 Textdateien mit je 40 Zeilen und einem eigenen Codewort in den Ordner des Chats legen.
3. Pro Zug eine Datei lesen lassen und nach dem Codewort fragen, 16 Züge.
4. LU beenden, neu starten, nach den Codewörtern der Dateien 2 und 5 fragen, „without reading any file again“.

Vorher (v3.1.3): ab etwa Zug 3 fasst jeder Zug neu zusammen, gespeichert wird nie.
Vorher (v3.1.4 bis v3.1.9): gespeichert wird, aber fast jeder Zug schreibt trotzdem eine Zusammenfassung.
Nachher: eine Zusammenfassung alle zwei bis drei Züge, jede bleibt.

## Tests

`src/lib/__tests__/agent-auto-compact-is-kept-a83.test.ts`, 8 Fälle grün.

- Ohne die Änderung dieses Zweigs rot: „a summary the run writes about earlier turns is kept, not written again at the next turn“.
- Ohne den Fix aus v3.1.4 rot: „the turn start asks the run's question“ (0 gespeichert).
- Drei Fälle prüfen, wann gespeichert werden darf und wann nicht.

Ganze Testreihe: 29.661 grün, 127 übersprungen, 0 rot. Typprüfung und ESLint sauber.

## Was die Beweis-Session im echten Build prüfen muss

1. Die Schritte oben im Agent-Modus. Im Verlauf steht oben „Compacted, X → Y“, links in der Leiste kommt je Kompaktierung ein Strich dazu.
2. Nie zwei Züge hintereinander mit „Compacting conversation“ aus demselben Grund. Einzelne direkte Folgen sind bei 16K möglich, wenn das Fenster wieder voll ist.
3. Nach dem Neustart sind Zeile und Striche noch da, und die Frage nach den alten Codewörtern stimmt.
4. Einmal unter Windows, dort war der Melder. Hier lief nur der Mac.
5. Wenn möglich mit 28K-Fenster und einem MCP-Server, wie beim Melder.

## Offene Restzweifel

- 28K-Fenster und MCP-Server sind nicht echt gelaufen. Für 28K gibt es nur die Simulation auf dem Stand vor diesem Zweig (30 Züge, 1 bis 9 gespeichert, nie zwei Zusammenfassungen im Lauf hintereinander).
- Bei 16K bleibt eine Zusammenfassung alle zwei bis drei Züge, weil Anweisungen und Werkzeugliste schon viel Platz brauchen. Mit der Länge des Chats wächst die Zusammenfassung (von 0,6K auf 2K Tokens) und braucht länger.
- Nebenpunkte des Melders: Abgeschnittene Zusammenfassungen werden seit v3.1.4 abgelehnt. Nicht bearbeitet und nicht geprüft: Kompaktierung nach einem Überlauf-Fehler des Servers, Bilder in der Zusammenfassung, Markup in Zusammenfassungen, die Größenregel bei kurzen Abschnitten. Er hat selbst angeboten, daraus eigene Issues zu machen.
- #380 und #381 wurden nicht untersucht. Der Fix berührt sie nur insofern, als ältere Fakten im Agent-Modus zuverlässiger mitgehen.

## Antwortentwurf für das Issue (nicht gesendet)

> thanks for the detailed report, you were right. in agent mode the summary was thrown away after every turn and then written again. since 3.1.4 it gets saved, but i found that the one written in the middle of a run was still lost, so many turns paid for it twice. that is fixed too and comes with 4.0.0.
>
> i ran a long agent chat with a local model on a 16k window. every summary was kept, it was still there after a restart, and the model still knew things from the first few turns.
>
> on a 16k window you will still see a summary every two or three turns, because the window fills up that fast. the other points you listed are not part of this fix, feel free to open separate issues for the ones that still bother you.
