# A193: Anfrage ohne Nutzernachricht

Stand 31.12.2026, Zweig `fix-400-a193-ohne-nutzernachricht`, Basis `kandidat/319`. Alles gegen einen nachgestellten Server mit der Regel der Qwen3.5-Vorlage, kein bezahlter Lauf.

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
| Sprachmodus | nur gelesen: fragt erst, nachdem jemand gesprochen hat |

## Eine Regel für alle, die nach einem 400 noch einmal fragen
Die Regel steht einmal in `mobile-client/agent-core.js` (`mayDropAField`). Von dort nehmen sie die App, die Handy-App und die Handy-Seite im Browser. Der Sprachmodus ist Python und trägt dieselben drei Muster in `refused.py`; ein Test vergleicht sie Zeichen für Zeichen, und beide Seiten laufen über dieselbe Fall-Liste (`refused.json`).

| Stelle | Vorher bei einer Absage des Gesprächs | Jetzt |
|---|---|---|
| Sprachmodus | dreimal gesendet (nachgestellt), ohne Zusatzfelder sogar mit denselben Feldern | einmal |
| Anthropic, Chat und Werkzeuge | zweimal im Anbieter, der Chat fragte danach noch einmal | einmal |
| Handy-App, Chat und Agent | zweimal | einmal |
| Handy-Seite im Browser, Chat und Agent | zweimal | einmal |
| LU Cloud, eigene Server, Ollama | im ersten Teil behoben | einmal |

Ohne eigenes Wiederholen, sie fragen über dieselben Anbieter: Vergleich, Unteragenten, Workflows, Gedächtnis, Zusammenfassung, Architekt, Bildschirmsteuerung, Prompt-Verbesserung. Einen eigenen Aufruf für Chat-Titel gibt es nicht.

Weiter erlaubt, weil sich dabei das Gespräch selbst ändert: ein zu langer Verlauf wird gekürzt noch einmal gesendet, ein Bild wird weggelassen, wenn das Modell keine Bilder liest.

## Tests
- Ohne den Fix rot: 4 von 9 Fällen in Chat, Agent und Code, der Gruppenfall und 12 von 16 zu Form und Wiederholung.
- Zweiter Teil ohne den Fix rot: 4 Fälle im Sprachmodus (dazu die Erkennung von LU Cloud), je einer für Anthropic Chat, Anthropic Werkzeuge, Handy-App, Handy-Seite Chat und Handy-Seite Agent.
- Sprachmodus: 344 Tests grün, 3 übersprungen (brauchen die Sprachmodelle). Handy-Seite: die 9 Tests zum Zusammenbau grün.
- Mit dem Fix: vitest ganz grün, `tsc -b` und eslint sauber. Rust unverändert.

## Nicht geprüft
Ein echter Lauf gegen LU Cloud, ein echtes Gespräch im Sprachmodus, ein echtes Handy und die gebaute App.

## Zusammenführen
Mit PR 484 und PR 492 gibt es je einen Konflikt und je eine Stelle, die Git **nicht** meldet. Die genauen Zeilen stehen im Text von PR 487. Beides durchgespielt (erst 492, dann 484): `tsc -b` sauber, 19.258 Tests aus `src/api`, `src/hooks` und `src/lib` grün.
