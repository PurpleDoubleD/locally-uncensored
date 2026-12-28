# Issue #255: Memory in langen Story-Chats

Stand 27.12.2026, Zweig `claude/fix-400-issue-255-4abf61`, abgezweigt von `kandidat/319`.

| Teilfehler | Ergebnis |
|---|---|
| 1. Eintrag wird bei 500 Zeichen abgeschnitten | schon behoben seit v3.1.3, hier nachgewiesen; **ein Folgefehler gefunden und hier behoben** |
| 2. „Injected into prompt“ zeigt etwas anderes, als gesendet wird | schon behoben seit v3.1.3, hier nachgewiesen; ein irreführender Hinweistext korrigiert |
| 3. Auto-extract überschreibt handgeschriebene Einträge | für selbst angelegte Einträge schon behoben seit v3.1.3; **eine Lücke gefunden und hier behoben** |

Der Melder hat Teil 1 und 2 in 3.1.3 selbst bestätigt (Kommentar im Issue).
Seine drei übrigen Wünsche (Suchwörter für nomic, Wahl des Embedding-Modells, mehrere Einträge
auf einmal in ein Projekt) stecken seit `b60d2ec81` auf `kandidat/319`, aber **nicht** in v3.1.9.

## Ursache je Teilfehler

1. Beim Bauen der Anfrage schnitt eine feste Zeile jeden Eintrag nach 500 Zeichen ab, mitten im Satz und
   ohne Hinweis. Seit 3.1.3 gilt die Einstellung „Characters per memory“ (Standard 3000), ein Schnitt fällt
   auf ein Satzende und ist im Text markiert. Folgefehler: Passte ein Eintrag nicht mehr ganz ins Token-Budget,
   fiel er oft komplett weg statt gekürzt mitzugehen, weil der Kürzungshinweis selbst das Budget knapp sprengte.
2. Die Anzeige suchte beim Öffnen neu, mit leerer Frage und ohne Projekt, und zeigte nur 800 Zeichen davon.
   Seit 3.1.3 merkt sich der Speicher je Chat den Block, den er für die letzte Anfrage geliefert hat, und
   die Anzeige gibt genau diesen aus.
3. Die Antwort „UPDATE“ des Modells ersetzte den Text des Eintrags, egal wer ihn geschrieben hatte. Seit 3.1.3
   sind selbst angelegte Einträge geschützt; ein automatischer Eintrag, den der Nutzer **danach selbst
   umgeschrieben** hatte, galt aber weiter als automatisch und wurde beim nächsten UPDATE ersetzt.

## Geändert

- `src/stores/memoryStore.ts`: Schreibt der Nutzer einen Eintrag um, gilt der Text ab dann als seiner. Das
  greift an einer Stelle für alle Bearbeitungsfelder (Gehirn-Symbol, Einstellungen, Handy).
- `src/stores/memoryStore.ts`: Passt ein gekürzter Eintrag nicht, wird etwas mehr gekürzt, statt ihn wegzulassen.
- `src/api/mcp/builtin-tools.ts`: Das Memory-Werkzeug des Agenten meldet sich als „automatisch“, seine Texte
  gelten also nicht als Text des Nutzers.
- `src/components/chat/MemoryDebugPanel.tsx`: Bei gekürzten Einträgen stand „Cut at the length limit“, auch
  wenn das Token-Budget der Grund war. Der Hinweis nennt jetzt beide Einstellungen.

## Vorher und nachher

`e2e/memory-long-story-255.spec.ts` bedient die echte Oberfläche und liest die Anfrage mit, die beim Modell
ankommt. Tauri-Brücke, Modellantworten und Vektoren sind nachgestellt. Derselbe Test lief gegen den Stand 3.1.1
(`cb2971030`, Quelltext, auf den sich die Meldung bezieht) und gegen diesen Zweig:

| Prüfung | 3.1.1 | dieser Zweig |
|---|---|---|
| Eintrag mit 1.180 Zeichen, gesendeter Block | 606 Zeichen, Ende fehlt | 1.286 Zeichen, Eintrag vollständig |
| Projekt-Chat, gesendet | Umbrella day, Tea, Bakery | Umbrella day, Tea, Bakery |
| Projekt-Chat, angezeigt | nur Tea, Bakery | zeichengleich mit dem Gesendeten |
| selbst angelegt, nach UPDATE | 27 Zeichen, ersetzt | 1.180 Zeichen, unverändert |
| automatisch, dann umgeschrieben, nach UPDATE | 27 Zeichen, ersetzt | 1.180 Zeichen, unverändert |

Die letzte Zeile war auch auf `kandidat/319` vor diesem Fix noch falsch: Der Test „an extracted memory the user
rewrote by hand keeps the text of the user“ war dort rot und ist mit dem Fix grün.

Der Folgefehler aus Teil 1 in Zahlen: 568 Kombinationen aus Text, Titel und Budget. Vorher ging in 281 davon
der ganze Eintrag verloren, jetzt in keiner (Test „a memory longer than the token budget goes cut, it is never
dropped whole“). Zwei vorhandene Tests hatten sich auf das Weglassen verlassen; ihre Budgets sind jetzt so klein,
dass wirklich kein Platz bleibt.

Gegenprobe auf dem veröffentlichten v3.1.9 (nur Einzeltests, nicht e2e): 32 von 36 grün, darunter alle
ursprünglichen Fälle der Meldung. Rot sind genau die vier Tests zu dem, was dieser Zweig behebt: umgeschriebener
Eintrag wird ersetzt (2 Tests), langer Eintrag fällt weg (281 Fälle), falscher Hinweistext.

Der Kommentar des Melders vom 01.12.2026 meldet keinen neuen Fehler. Er bestätigt ganze Einträge, richtige Anzeige,
Anheften und den Schalter, stellt klar, dass bei ihm ein automatischer Eintrag überschrieben wurde, und nennt die drei
Wünsche, die auf `kandidat/319` schon enthalten sind. Offen lässt er nur, wie gut die Suche unter vielen japanischen
Einträgen trifft; das will er bei Bedarf getrennt melden.

Bilder in [issue-255-bilder](issue-255-bilder): `1-lang-*`, `2-anzeige-*`, `3-*`, je `vorher-311` und `nachher`.

Der e2e-Lauf hier nutzte einen Chromium, der schon auf dem Mac lag, über eine Wegwerf-Konfiguration, weil der
zur Playwright-Version passende Browser fehlt. Vite war 8.3.8 statt der festgelegten 8.4.2 (kopierte
`node_modules`), deshalb startet dort der normale e2e-Server wegen `--bypass-lock` nicht.

## Tests, die es absichern

- `e2e/memory-long-story-255.spec.ts` (alle drei Teile, 4 Fälle)
- `src/hooks/__tests__/memory-own-words-survive-extraction-255.test.ts` (Teil 3, echter Ablauf der Extraktion)
- `src/components/chat/__tests__/memory-panel-edit.test.tsx` (Teil 3, über das Bearbeitungsfeld)
- `src/components/chat/__tests__/memory-sent-preview-255.test.tsx` (Teil 2 und der Hinweistext)
- `src/stores/__tests__/memory-long-story-chats-255.test.ts` (Teil 1 bis 3, um den Folgefehler ergänzt)

## Was die Beweis-Session im echten Build prüfen muss

Eigenes Testprofil, lokales Modell, Embedding-Modell vorhanden (`nomic-embed-text` oder LU Engine).

1. **Lang:** Settings > Memory, Token-Budget auf 4000. Eintrag mit etwa 1.500 Zeichen anlegen, eine
   erfundene Tatsache im letzten Satz. Danach fragen. Erwartet: Das Modell nennt sie, und in der Anzeige am
   Gehirn-Symbol steht der Text bis zum letzten Satz, ohne `[cut: …]`.
2. **Anzeige:** Dem Chat eine Projekt-ID geben, einen Eintrag im Projekt und zwei ohne Projekt anlegen, nach
   dem Projekt-Eintrag fragen. Erwartet: „Last request“ enthält ihn. Den angezeigten Block mit dem Block
   `<remembered_context>` im Mitschnitt der Anfrage vergleichen, er muss gleich sein.
   Dann das Token-Budget auf 300 stellen und nach dem langen Eintrag fragen: Er steht gekürzt mit `[cut: …]`
   in der Anzeige, nicht unter „Left out“.
3. **Überschreiben:** „Auto-extract memories“ an. Einen Eintrag von Hand anlegen, dazu einen automatischen
   entstehen lassen und dessen Text im Gehirn-Symbol umschreiben. Je mindestens drei Runden über beide Themen
   reden, Antworten länger als 100 Zeichen. Erwartet: Beide Texte bleiben Zeichen für Zeichen gleich.
   Ob das Modell wirklich UPDATE antwortet, ist Zufall. Deshalb im Mitschnitt nachsehen, ob eine Anfrage mit
   „memory reconciliation system“ lief und UPDATE zurückkam; ohne das zählt der Durchgang nicht.

## Offene Restzweifel

- **Mit Werkseinstellung wird ein sehr langer Eintrag weiter gekürzt**, jetzt möglichst am Satzende, markiert
  und mit Namen in der Anzeige. Grund ist das Token-Budget für alle Einträge zusammen. Gemessen für einen
  einzelnen Eintrag: Fenster 4K etwa 340 japanische oder 1.100 englische Zeichen, 8K etwa 960 oder 3.100,
  32K und 256K etwa 1.220 oder 3.900 (bei Englisch greift vorher die Grenze von 3.000 Zeichen). Wer mehr will,
  stellt das Token-Budget höher. Ob der Standard steigen soll, ist Davids Entscheidung.
- Einträge, die ein Nutzer **vor** diesem Fix umgeschrieben hat, sind nicht erkennbar und bleiben ungeschützt,
  bis er ihren Text noch einmal ändert.
- Das Memory-Werkzeug im Agent-Modus kann einen Eintrag ersetzen, auch einen handgeschriebenen, und behält
  keine alte Fassung. Das ist nicht Auto-extract und hier nicht geändert.
- Nicht geprüft: echtes Modell, echter Build, Windows.

## Antwortentwurf für das Issue (nur mit Davids Go)

> thank you for testing 3.1.3 so carefully, and for the correction about the rewritten memory. it helped, because i found one gap that was left: when the app saved a memory by itself and you then rewrote it by hand, a later chat could still replace your text. in 4.0.0 a text you changed yourself stays exactly as you wrote it.
>
> the three things you still wished for are in 4.0.0 too: the search words for nomic, a choice of embedding model for ollama, and moving several memories into a project at once.
>
> one tip for long story days: if the brain icon says a memory was cut, set the token budget in the memory settings higher, then more of it goes out.
>
> if the search picks the wrong day once you use your full set of memories, please open a new report and i will look at it.
