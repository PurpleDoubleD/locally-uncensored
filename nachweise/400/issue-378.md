# Issue 378: Ein eingefügter Name `user/repo` ergibt „No models found“

**Ergebnis: behoben und am 27.12.2026 in einer echten Mac-App nachgewiesen, vorher und nachher.** Der Fehler steckt in v3.1.9 und in `kandidat/319` (`60adbc840`) gleichermaßen.

## Ursache
Drei Lücken, die sich überlagert haben:

1. **Kein Hinweis auf Enter.** LU fragt Hugging Face erst nach Enter. Davor durchsucht das Feld nur die eigene Liste, meldete aber schon „No models found“.
2. **Die Meldung blieb auch bei Treffern stehen.** Nach Enter standen die Treffer da und direkt darunter weiter „No models found“.
3. **Der nackte Name wurde verfälscht.** LU hängte „gguf“ an den Suchtext. Ein GGUF-Repo, dessen Name das Wort nicht enthält, wurde so auch nach Enter nie gefunden, obwohl es genau benannt war.

Der gemeldete Name `meta-models/Muse-Glimmer-1.5-30B` lieferte nach Enter schon vorher Treffer. Wahrscheinlich hat der Melder also Enter nicht gedrückt oder die Meldung unter den Treffern gelesen. Bestätigt ist das nicht.

## Was geändert wurde
- `src/lib/hf-to-provider.ts`: `parseHfRepoName` erkennt `user/repo` ohne Domain.
- `src/api/discover.ts`: Ein solcher Name geht direkt an das Repo. Hat es keine GGUF-Datei, sucht LU mit dem unveränderten Namen und zeigt die GGUF-Kopien. Gibt es auch keine Kopie, nennt die App den Grund.
- `src/components/models/DiscoverModels.tsx`: Vor Enter steht „Not in this list. Press Enter to search Hugging Face.“ „No models found“ erscheint nur noch, wenn Hugging Face gefragt wurde und nichts da ist.

Kein neues Bedienelement, keine neue Einstellung, keine neue Abhängigkeit. Die Suche startet bewusst nicht von selbst: So geht nichts ins Netz, bevor man Enter drückt.

Die Suche in der Handy-Oberfläche nutzt dieselbe Funktion und findet nackte Namen damit ebenfalls. Dort wurde nur mit Tests geprüft.

## Nachstellen, vorher und nachher
Drei Debug-Apps mit eigener Test-Kennung und eigenem Datenordner: Tag `v3.1.9`, `60adbc840`, und derselbe Stand mit Fix (`fbe7d6eec`). Schritte: Models, Chat, Get new, Text ins Suchfeld einfügen, ablesen, Enter, ablesen. v3.1.9 und Kandidat ohne Fix verhielten sich gleich.

| Eingabe | vorher | nachher |
|---|---|---|
| `meta-models/Muse-Glimmer-1.5-30B`, vor Enter | „No models match your search“ und „No models found“ | „Not in this list. Press Enter to search Hugging Face.“ |
| dasselbe, nach Enter | 2 Treffer **und** beide Meldungen | 2 Treffer, keine Meldung |
| `HauhauCS/Muse-Glimmer-1.5-30B-Uncensored-HauhauCS-Aggressive`, nach Enter | kein Treffer, „No models found“ | genau dieses Repo |
| `bartowski/Muse-Glimmer-1.5-30B-GGUF`, nach Enter | Repo gefunden **und** beide Meldungen | Repo gefunden, keine Meldung |
| `muse glimmer 1.5`, nach Enter | Treffer **und** beide Meldungen | Treffer, keine Meldung |
| `zzqx/gibt-es-nicht`, nach Enter | „No models found“ | „No models found“ |

Bilder liegen im Notizordner der Zentrale unter `issue-378/` (`vorher-…`, `nachher-…`), nicht im Repo.

## Tests
- `src/api/__tests__/a-bare-hf-repo-name-finds-its-repo-378.test.ts`
- `src/components/models/__tests__/the-search-says-enter-asks-hugging-face-378.test.tsx`

Ohne Fix: 18 von 19 rot. 11 davon prüfen `parseHfRepoName` direkt und sind rot, weil es die Funktion noch nicht gab. Die übrigen 7 prüfen das Verhalten von Suche und Seite. Grün war nur die Gegenprobe. Mit Fix: alle grün. Ganze Oberflächen-Testreihe: 29.676 bestanden, 127 übersprungen, 0 Fehler. `tsc -b` und eslint auf den geänderten Dateien sauber. Rust ist unverändert, die Rust-Tests liefen nicht.

## Was die Beweis-Session im echten Build prüfen muss
1. Models, Chat, Get new. `meta-models/Muse-Glimmer-1.5-30B` mit Cmd+V (Windows, Linux: Ctrl+V) einfügen: Hinweis auf Enter, kein „No models found“.
2. Auf der echten Tastatur Enter drücken: Treffer, keine Meldung darunter.
3. `HauhauCS/Muse-Glimmer-1.5-30B-Uncensored-HauhauCS-Aggressive` einfügen, Enter: genau dieses Repo.
4. Eine volle Adresse einfügen, Enter: Es öffnet sich wie bisher der Dialog mit der Dateiauswahl.
5. Einmal unter Windows oder Linux. Der Melder nutzt CachyOS, und dort sieht die Seite anders aus als auf dem Mac.

## Offene Restzweifel
- Einfügen und Enter kamen per Programm, nicht von der echten Tastatur. Geprüft wurde ein Debug-Build, nicht das signierte Paket.
- Windows und Linux: nur Tests, keine echte App.
- Kein Download wurde ausgelöst. Dass „Get“ bei einem so gefundenen Repo lädt, ist nicht geprüft.
- Der Hinweis erscheint nur, wenn die eigene Liste nichts findet. Kommt mit PR 376 Muse Glimmer in die Liste, zeigt dieselbe Eingabe womöglich gleich den eigenen Eintrag statt des Hinweises. Dann für Punkt 1 einen anderen Namen nehmen.
- Treffer der vorigen Suche bleiben wie bisher stehen, bis man wieder Enter drückt. Der Hinweis steht dann darüber.
- Die v3.1.9-App wurde mit den Paketen des Kandidaten gebaut.

## Antwortentwurf für das Issue (nicht gesendet)
> hey, thanks for the report, you were right. lu only asks hugging face after you press enter, but it already said no models found before that, and it even kept saying it below the results. in 4.0.0 it tells you to press enter first. a pasted name like meta models/muse glimmer now goes straight to that model, or shows you the versions of it that run in lu. i also fixed names that were never found at all, even when you pasted them exactly.
