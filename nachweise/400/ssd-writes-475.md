# #475: LU schreibt während jeder Antwort dauernd auf die Platte

Stand 30.12.2026, Basis `kandidat/319` 3b671c504. Gemessen auf dem Mac, Linux und Windows sind ungeprüft.

## Ursache (bestätigt, und schlimmer als vermutet)

1. Alle Chats liegen als ein einziger Wert in der Datenbank. Jeder Zwischenstand einer Antwort schrieb alles neu.
2. Die Grenze "höchstens alle 2 Sekunden" griff bei großem Verlauf nicht. Kam während eines Schreibvorgangs neuer Text an, folgte der nächste sofort. Dauert das Schreiben etwa so lang wie der Abstand zweier Wörter, hört es nie auf: rund 1026 Komplettschreibungen in einer Minute.
3. Die Sicherungsdatei wurde während einer Antwort etwa alle 5 Sekunden komplett neu geschrieben.

## Messung

Echtes WebKit (Playwright) mit Wegwerf-Profil, gebaute App, nachgestelltes Modell mit 20 Wörtern je Sekunde, Antwort 60 Sekunden. Gezählt ist je Minute, was die App an Datenbank und Sicherungsdatei übergibt. "Platte" ist der Zähler des Betriebssystems für den WebKit-Prozess, der die Datenbank schreibt.

| Verlauf | Datenbank vorher | nachher | Sicherungsdatei vorher | nachher | Platte vorher | nachher |
|---|---|---|---|---|---|---|
| klein, 6 Chats, 0,04 MB | 1,58 MB | 0,87 MB | 0,84 MB | 0,84 MB | Zähler zeigt 0 | Zähler zeigt 0 |
| groß, 398 Chats, 18,3 MB | 18.779 MB | 0,22 MB | 228 MB | 0,03 MB | 37.725 MB | 0,004 MB in der ganzen Runde |
| sehr groß, 1257 Chats, 57,9 MB | nicht gemessen | 0,22 MB | nicht gemessen | 0,04 MB | nicht gemessen | 0,004 MB in der ganzen Runde |

- "Sehr groß vorher" ist ausgelassen, weil schon der Lauf mit 18 MB rund 38 GB auf die Platte schrieb.
- Die Sicherungsdatei ist hier nur gezählt, nicht geschrieben. Der Rust-Teil hat eigene Tests.
- Nicht in der Tabelle: Ab und zu schreibt LU einen vollständigen Stand (Datenbank und Sicherungsdatei, je einmal die Verlaufsgröße). Das passiert nach dem Start, beim Löschen eines Chats (nur Datenbank), vor einem Update und sonst in Abständen, die mit der Größe wachsen: bei 18 MB nach gut 6 Minuten, bei sehr großem Verlauf nach 15 Minuten, während einer laufenden Antwort nach 30 Minuten.

## Was sich ändert

- **Datenbank:** Der vollständige Wert bleibt im bisherigen Format. Daneben liegen kleine Zeilen nur für geänderte Nachrichten (`src/lib/chat-journal.ts`). Beim Lesen setzt LU beides zusammen. Ein neuer vollständiger Wert entfernt die Zeilen im selben Vorgang.
- **Takt:** Während einer Antwort höchstens alle 2 Sekunden. Sehr große Antworten (Agent mit vielen Werkzeugschritten) bekommen Pausen bis 10 Sekunden.
- **Sicherungsdatei:** `store_backup.json` bleibt im bisherigen Format. Was seitdem neu ist, steht in `store_backup.recent.json`, während einer Antwort höchstens alle 30 Sekunden, nach ihrem Ende innerhalb weniger Sekunden. Beim Wiederherstellen setzt Rust beide zusammen. Eine kleine Datei, die nicht zur großen gehört, wird ignoriert. Unter 256 KB bleibt es bei der ganzen Datei.
- **Handy:** Zeilen und kleine Datei sind dort aus, weil dort eigene, am Gerät gemessene Regeln gelten. Nur der Fehler aus Punkt 2 der Ursache ist auch dort behoben.

## Übergang und Rückweg

- Bestehende Chats werden gelesen wie bisher. Es gibt keinen Umbau beim Start.
- Eine ältere LU öffnet dasselbe Profil mit dem letzten vollständigen Stand. Was danach kam, sieht sie nicht. Es bleibt aber liegen und kommt in der neuen Version wieder.
- Ausnahme: Schreibt man in der älteren Version in genau so einem Chat weiter, gilt dort ihr Stand.
- Vor einem Update über LU wird ein vollständiger Stand geschrieben.

## Tests

| Fall | Beleg |
|---|---|
| Absturz mitten in der Antwort | Alle WebKit-Prozesse mit `kill -9` beendet: Chats da, von 4479 Zeichen fehlten 480 (rund 1 Sekunde). Dazu `e2e/ssd-writes-475.spec.ts` in Chromium: rot am alten Bau (3 Komplettschreibungen), grün am neuen |
| Fenster zu mitten in der Antwort | WebKit: Chat da, rund 1 Sekunde Text fehlte |
| Alte Version, dann wieder neue | Echter Bau von 3b671c504 auf demselben Profil: die geprüften Chats beider Versionen da |
| Zwei Chats gleichzeitig, Agent mit 60 Schritten und 3 MB, Löschen, fehlgeschlagenes Schreiben, zweites Fenster | `src/lib/__tests__/chat-journal.test.ts` |
| Beliebige Änderungsfolgen lesen sich exakt zurück | ebenda, 60 Folgen mit je 25 Änderungen |
| Sicherung wiederherstellen | ebenda (beide Dateien zusammen gleich dem Stand der App) und `src-tauri/src/commands/system.rs` (Zusammensetzen, fremde kleine Datei, "Clear backup") |

## Offen für die Beweis-Session

1. Linux mit dem echten AppImage: `/proc/<pid>/io` von LU und WebKitNetworkProcess, dazu `/sys/block/<gerät>/stat`, 60 Sekunden während einer Antwort mit rund 20 MB Verlauf, alter und neuer Bau. Erwartet: weit unter 1 MB/s statt rund 27 MB/s.
2. Dort `store_backup.recent.json` während der Antwort ansehen, LU mit `kill -9` beenden, neu starten: Chat und Antwort bis auf rund 2 Sekunden da.
3. Die Datenbank wegsichern und entfernen, LU starten: Alle Chats kommen aus den beiden Sicherungsdateien zurück.
4. Windows: dieselben Schritte 2 und 3.

## Prüfläufe

- Vitest ganz: 29.646 grün, ein roter Fall war die Prüfliste der Rust-Befehle (neuer Befehl `backup_stores_recent`), danach ergänzt und grün.
- Rust ganz: 4144 grün. Ein LM-Studio-Abbruchtest war nur im Hintergrundlauf rot und im Vordergrund grün. clippy sauber.
- 61 Browsertest-Dateien rund um Chat, Agent, Code, Erinnerungen, Remote: 246 grün, 5 rot. Dieselben 5 sind auf 3b671c504 ebenfalls rot (character-hub, memory-import-dedupe, memory-import-history, remote-memory zweimal). Die übrigen 152 Dateien liefen nicht.
