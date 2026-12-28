# Issue #438: „chat model is broken“, das Modell antwortet nur mit Wörtern in eckigen Klammern

Stand 28.12.2026, Zweig `fix-400-issue-438`, abgezweigt von `kandidat/319` (`60adbc840`).

| Teil | Ergebnis |
|---|---|
| Caveman „Full“: kleine Modelle schreiben das Muster aus der Vorgabe ab | nachgestellt und **behoben** |
| Caveman „Ultra“: dieselben Modelle schreiben die Liste der Kürzel ab | dabei gefunden und **behoben** |
| Caveman geht von selbst an | **kein Weg gefunden**, ab Werk aus |
| „nothing is really working“ | **offen**, der Melder nennt nichts Weiteres |

## Was der Melder zeigt

Windows 11, RTX 4060 Ti 8 GB, Qwen3.5-9B-abliterated Q4_K_M, Version nicht genannt. Frage „hi what you can do?“, Antwort
„[AI] [list] [abilities]. [code] [run] [help]. [ask] [task].“

Neben „Plugins“ sind zwei Punkte zu sehen. Ihre Farbwerte im Bild passen zu Neurons (hellblau) und Caveman (rosa). Beide waren also an.

## Ursache

Die Vorgabe von „Full“ enthielt „Pattern: [thing] [action] [reason]. [next step].“ Kleine Modelle füllen dieses Muster aus,
statt normal zu antworten. „Ultra“ enthielt „DB/auth/config/fn/impl/req/res“ und „X -> Y“, das kam ebenso zurück.

## Kann der Modus von selbst angehen?

- Ab Werk steht er auf aus (`src/lib/constants.ts`), stichprobenweise auch in 2.4.0, 2.5.0, 3.0.0, 3.1.0 und 3.1.9.
- Ein Update ergänzt nur fehlende Werte und behält gespeicherte. Alte Profile ohne den Wert bekommen „aus“ (Test).
- Einschalten geht über das Plugins-Menü, die Optionen am Handy und, wenn man das Modell darum bittet, über eine Karte,
  die der Nutzer annehmen muss.
- Der Schalter allein macht „Lite“ an. Für „Full“ braucht es einen zweiten Klick.
- Nicht ausgeschlossen: Beim Melder lag noch ein Profil von einer früheren Installation. Dann gilt, was dort gespeichert war.

## Geändert

- `src/lib/constants.ts` und wortgleich `mobile-client/caveman.js`: „Full“ und „Ultra“ beschreiben den Stil in Sätzen, ohne
  Muster und ohne Liste zum Abschreiben. „Lite“ bleibt, dort trat nichts auf.
- Die kurze Erinnerung vor jeder Nachricht steht weiter in eckigen Klammern. Ohne Klammern war es im Vergleich nicht besser,
  und an den Klammern erkennt LU sie, falls ein Modell sie zurückgibt.
- Kein neues Bedienelement, keine neue Einstellung.

Eine Zwischenfassung („Answer the request itself …“) ist verworfen: „Ultra“ rief damit im Agent-Modus sein Werkzeug 0 von 8 Mal auf.

## Echter Lauf vorher und nachher

Modelle, die schon auf dem Mac lagen: eine andere Fassung von Qwen3.5-9B (Q4_K_M, nicht genau die des Melders) und qwen2.5:0.5b.
Temperatur 0,7, Nachdenken aus. Gezählt sind Antworten, die das Muster oder die Liste zurückgeben.

**Mit genau dem Text, den die App schickt** (Qwen3.5-9B):

| Stufe | Frage | vorher | nachher |
|---|---|---|---|
| Full | „hi what you can do?“ | 7 von 30, darunter „[AI] [code] [help]. [ask].“ | 0 von 30 |
| Full | RAM und VRAM, deutsch | 5 von 10 | 0 von 10 |
| Ultra | „hi what you can do?“, Klammern | 1 von 30 | 0 von 30 |
| Ultra | „hi what you can do?“, Kürzelliste | 6 von 30 | 0 von 30 |
| Ultra | RAM und VRAM, deutsch | 0 von 10 | 0 von 10 |

**Nur mit der Caveman-Vorgabe**, vier Fragen, beide Modelle, je 80 Antworten pro Stufe, Klammern:

| Stufe | vorher | nachher |
|---|---|---|
| Lite | 0 | 0 (Text unverändert) |
| Full | 26 | 1 (das 0.5B-Modell) |
| Ultra | 1, dazu 7 von 10 mit Kürzelliste (9B, Frage des Melders) | 0, Kürzelliste 0 von 10 |

Werkzeug im Agent-Modus (9B, 16 Läufe): Full 15 vorher, 16 nachher. Ultra 15 und 15. Lite 16 und 16.
„Full“ antwortet jetzt etwas länger (Mitte 136 statt 100 Zeichen), „Ultra“ etwas kürzer (67 statt 76).

**In der Oberfläche:** Caveman im Menü eingeschaltet, Frage gestellt, Antwort vom echten Modell. Beim Start stand der Modus auf „off“.
Unsichtbarer Browser mit nachgebildeter Tauri-Brücke, kein fertiges Programm. Je 5 Antworten, mit Klammern vorher 1, nachher 0.
Der Modellname im Bild ist gesetzt, geantwortet hat die Fassung vom Mac. [vorher](issue-438-bilder/vorher.png), [nachher](issue-438-bilder/nachher.png)

## Tests

- `src/lib/__tests__/caveman-nothing-to-copy-438.test.ts` (neu, 15 Fälle): kein Muster, keine Liste, gleiche Worte in beiden Dateien,
  ab Werk und nach einem Update aus. Mit dem alten Text 4 Fälle rot (Stand mit 12 Fällen).
- Ganze vitest-Reihe 29672 bestanden, 0 rot, 127 übersprungen. `tsc -b` und eslint ohne Fehler.

## Nicht geprüft

- Genau das Modell des Melders, Windows und ein fertiges Programm.
- Rust-Tests: kein Rust geändert, aber `mobile-client/caveman.js` wird beim Bau in die Handy-Seite eingesetzt. Dieser Bau lief nicht.

## Für die Beweis-Session

Im gemeinsamen Build: Plugins, Caveman an, „Full“, mit einem kleinen Qwen3.5 mehrmals „hi what you can do?“ in neuen Chats fragen. Es
dürfen keine Wörter in eckigen Klammern kommen. Danach dasselbe mit „Ultra“.

## Antwortentwurf (nicht gepostet)

Im Issue steht seit 28.12., 13:36 UTC, schon unsere erste Antwort (Caveman ausschalten). Der Entwurf ist für nach der Veröffentlichung:

> hey, found it. caveman mode gave the model a little pattern to follow, and small models just copied the pattern instead of answering you. i rewrote it, so in 4.0.0 you get short but normal answers with it on. if you want full answers, just leave caveman mode off under plugins. you also wrote that nothing is really working. if there is anything else, tell me what you clicked and what happened and i will look at it
