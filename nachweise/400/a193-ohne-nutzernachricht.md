# A193: Anfrage ohne Nutzernachricht

Stand 30.12.2026, Zweig `fix-400-a193-ohne-nutzernachricht`, Basis `kandidat/319`. Alles gegen einen nachgestellten Server mit der Regel der Qwen3.5-Vorlage, kein bezahlter Lauf.

## Nachgestellt
Neuer Cloud-Chat mit Qwen3.5-9B, Denken an, Frage gesendet und gelöscht, während LU die Antwort vorbereitet: **sechs** Anfragen nur mit dem Systemtext, jede mit 400 abgelehnt. Das ist die gemeldete Zahl. Ob das betroffene Konto genau das getan hat, zeigt das Protokoll nicht.

## Ursache
1. LU speichert die Frage, wartet dann (Gedächtnis, Dokumente, automatische Zusammenfassung) und liest den Chat neu. „Löschen“ ist in dieser Zeit erlaubt. Die Anfrage ging trotzdem hinaus, ohne die Frage.
2. Bei einem 400 lässt LU nacheinander Zusatzfelder weg (3 Anfragen). Danach versuchte der Chat es „ohne Denken“ und ging dieselben Stufen noch einmal (weitere 3).

## Behoben
- **Frage gelöscht, bevor die Anfrage gebaut ist:** Es geht nichts hinaus, und die leere Antwort verschwindet. Gilt für Chat, Agent und Code. In der Gruppe wird der nächste Sprecher nicht mehr gefragt.
- **Jede Anfrage enthält eine Nutzernachricht:** Fehlt sie, setzt `normalize-system.ts` die kurze Zeile „Continue.“ davor. Das galt bisher nur für Begrüßungen, jetzt auch für einen Verlauf, der mit einem Werkzeugergebnis beginnt oder nur daraus besteht. Gilt für LU Cloud, LU Engine, Ollama und eigene Anbieter.
- **400 und 422:** Dieselbe Anfrage geht nie zweimal hinaus. LU Cloud: neuer Versuch nur, wenn die Antwort ein Zusatzfeld nennt, und dann ohne dieses Feld. Andere Server: auch dann, wenn sie keinen Grund nennen, weil ältere Server das Denkfeld so ablehnen.

## Geprüfte Wege
| Weg | Ergebnis |
|---|---|
| Frage gelöscht während der Vorbereitung (Chat, Agent, Code, Gruppe) | nachgestellt, behoben |
| Ganzer Chat gelöscht während der Vorbereitung | nachgestellt (normaler Chat), behoben |
| Verlauf beginnt mit Werkzeugergebnis, nur Systemtext | im Test an der Sendestelle, behoben |
| Begrüßung einer Persona | war schon richtig, Test ergänzt |
| Neu erzeugen, Bearbeiten, nur ein Bild gesendet, Workflow, Unteragent, Gedächtnis, Vergleich, Handy-Agent, Zusammenfassung | nur gelesen: enthalten immer eine Nutzernachricht |
| Sprachmodus | nur gelesen: fragt erst, nachdem jemand gesprochen hat. Nach einem 400 fragt er bis zu zweimal mit weniger Feldern nach; nicht geändert |

## Tests
- Ohne den Fix rot: 4 von 9 Fällen in Chat, Agent und Code, der Gruppenfall und 12 von 16 zu Form und Wiederholung.
- Mit dem Fix: vitest ganz grün, `tsc -b` und eslint sauber. Rust unverändert.

## Nicht geprüft
Ein echter Lauf gegen LU Cloud und die gebaute App.
