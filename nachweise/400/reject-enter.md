# Enter auf „Reject“ führte den Befehl aus

Stand: 28.12.2026, Zweig `fix-400-reject-enter` von `kandidat/319` (3b671c504).

## Ursache

`ChatView.tsx` hörte im ganzen Fenster auf Enter und wertete es als „Approve“, solange der Fokus nicht in einem Eingabefeld lag. Lag er auf „Reject“, sagte dieser Weg Ja und hielt die Taste zugleich vom Knopf fern. Dasselbe geschah bei Fokus auf jedem anderen Knopf und ganz ohne Fokus.

Bilder, beide Male Fokus auf „Reject“ und Enter: `reject-enter-vorher.png` („Ran echo first“), `reject-enter-nachher.png` („Declined“).

## Was geprüft wurde

| Stelle | Vorher | Jetzt |
|---|---|---|
| Agent-Chat, Enter auf Reject (Leiste und Werkzeugblock) | **führt aus** | lehnt ab |
| Agent-Chat, Enter ohne Fokus oder auf einem anderen Knopf | **führt aus** | keine Antwort |
| Agent-Chat, Leertaste auf Reject | lehnt ab | lehnt ab |
| Agent-Chat, Tab-Reihenfolge | erst Reject, dann Approve | unverändert |
| Esc | lehnt ab, außer im Eingabefeld | lehnt ab, auch aus dem leeren Nachrichtenfeld |
| Zwei Freigaben, Enter gehalten auf Approve | **gibt auch die zweite frei** | nur die erste |
| Zwei Freigaben, langsamer Doppelklick auf Approve | **gibt auch die zweite frei** | nur die erste |
| Code-Tab (Terminal), Leertaste oder Enter beim Tippen | **führt aus**, „Run“ nahm sich den Fokus | keine Antwort |
| Code-Tab, Enter gehalten auf Run | **führt auch den zweiten Befehl aus** | nur den ersten |
| Code-Tab, Esc | stand auf dem Knopf, tat nichts | lehnt ab |
| Voice, Enter ohne Fokus auf einem Knopf | **gibt frei** | keine Antwort |
| Wächter, Systemfenster (macOS, Windows) | **Enter ist „Run“** | Enter ist „Don't run“ |
| Weitere Systemfenster (Sandbox lockern, Ordner, MCP, Voice) | **Enter ist das Ja** | Enter ist nicht das Ja |
| Computersteuerung, Webadressen, LU-Browser, Einstellungen, Plan, Handy koppeln | in Ordnung (gelesen) | unverändert |

## Behebung

- `src/hooks/useEscapeRejects.ts`: eine Tastenschicht für Chat, Code-Tab und Voice. Sie kennt nur Esc, und das heißt Nein.
- Jeder Knopf beantwortet genau den Aufruf, den er zeigt. Der zweite Klick eines Doppelklicks zählt nicht als Ja.
- `CodexConfirmDialog.tsx`: nimmt sich keinen Fokus mehr, jede Frage bekommt eine eigene Karte.
- `src-tauri/src/system_ask.rs`: ein Helfer statt sechs Kopien. Auf macOS und Windows steht das Nein vorn. Als Ja zählt nur der Knopf mit der Ja-Beschriftung.
- Der Hinweis „⏎ / Esc“ heißt jetzt „Esc rejects“. Zwei Sätze im Handbuch sind angepasst.

## Tests

- `e2e/approval-keys.spec.ts`, echte Tasten in der echten Oberfläche mit nachgebildetem Backend: 16 Fälle auf altem Code, 9 rot. Jetzt 17 von 17 grün in Chromium, 16 in WebKit (Tab-Fall ausgelassen, siehe unten).
- Verwandte Browsertests: 60 grün (samt den damals 16 Freigabetasten), dazu `freigabekarte`, `cloud-create-in-chat` und `memory-sync-storage` grün.
- Vitest ganz: 29.653 bestanden, 0 Fehler. `tsc -b`, eslint, `npm run cycles` sauber.
- Rust auf dem Mac: 4145 bestanden, 0 Fehler, clippy sauber.
- macOS-Systemfenster: Tastenbelegung eines `NSAlert` ausgelesen, ohne ihn anzuzeigen. „Run“ vorn: Run=Return. „Don't run“ vorn: Don't run=Return, Run ohne Taste. „Cancel“ vorn: Cancel=Escape, das Ja ohne Taste.

## 3.1.9

Derselbe Fehler. Dieselben 16 Fälle liefen gegen einen Checkout von `v3.1.9`: dieselben 9 rot. Auch der Wächter hat dort „Run“ vorn. Der Enter-Weg im Chat steht auch in 3.1.8.

## Offen

- **Linux:** Das Systemfenster (zenity) hat das Ja weiter vorn, Enter kann dort weiter freigeben. Umdrehen wäre schlimmer: Fenster schließen würde dann als Ja gelten.
- **Windows:** nur am Code der Bibliothek geprüft, nicht gelaufen.
- **Gebaute App** nicht gestartet, das Systemfenster nicht angezeigt.
- **Mac-Tastatur:** Tab springt in WebKit nur mit Option oder der Systemeinstellung „Tastaturnavigation“ auf Knöpfe. Freigeben geht dort sonst mit der Maus.
- **Voice, Sprechtaste an:** Die Leertaste auf einem Knopf spricht und drückt ihn nicht. Freigeben kann sie nicht.

### Schritte für den Windows-Block

1. Agent-Chat, Rechte auf „Ask“, Befehl ausführen lassen, Fokus auf Reject, Enter: der Befehl läuft nicht.
2. Settings, Agent, Wächter auf „system“, Befehl ausführen lassen, im Windows-Fenster Enter: der Befehl läuft nicht.
3. Dasselbe, Fenster mit X oder Esc schließen: der Befehl läuft nicht.
4. Dasselbe, „Run“ anklicken: der Befehl läuft.
