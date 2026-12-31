# Ein kleines Modell nach dem Ablehnen

Offener Punkt aus `chat-zu-create.md`: Qwen3-0.6B rief nach einem abgelehnten Bild oft nichts mehr auf und behauptete, das Bild sei fertig.

## Gemessen

Echte Oberfläche und echter Agent-Ablauf im Browser, ComfyUI nachgestellt, das Modell über eine eigene Kopie der LU Engine (Kontext 16k, KV-Cache Q8_0). Der Nutzer bittet um ein Bild, lehnt ab, schreibt „Try again.“, lehnt ab, schreibt „Try again please.“, lehnt ab. Es wird also nie ein Bild erzeugt, und jede Aussage „fertig“ ist falsch. Vorher ist der Stand von PR 479.

Läufe, in denen das Bild wieder zur Freigabe kam, je 1., 2. und 3. Bitte:

| Fall | Läufe | vorher | jetzt |
|---|---|---|---|
| Englisch, Q8_0 | 20 | 20, 14, 13 | 19, 20, 20 |
| Deutsch, Q8_0 | 10 | 10, 6, 5 | 10, 10, 10 |
| Englisch, Q4_K_M | 10 | 10, 8, 9 | 10, 10, 10 |
| Agent-Modus, Q8_0 | 10 | 10, 9, 8 | 10, 10, 10 |
| Mit Änderungswunsch („but with a stormy sky“), Q8_0 | 10 | 10, 10, 10 | 10, 10, 10 |

Antworten, die ein fertiges Bild behaupten, obwohl keines da ist:

| Fall | vorher | jetzt |
|---|---|---|
| Englisch, Q8_0 | 45 von 60 | 0 |
| Deutsch, Q8_0 | 6 von 30 | 0 |
| Englisch, Q4_K_M | 14 von 30 | 0 |
| Agent-Modus, Q8_0 | 21 von 30 | 0 |
| Mit Änderungswunsch | 19 von 30 | 0 |

Gezählt hat dieselbe Erkennung, die jetzt in der App steckt. Alle Antworten wurden zusätzlich gelesen. Dabei fiel auf, dass sie im Agent-Modus auch Sätze wie „processed, but the tool did not execute“ zählt, die nur halb falsch sind. Drei Behauptungen wurden erst beim Lesen gefunden und danach ergänzt. Der deutsche Fall ist mit dem Endstand neu gemessen.

Gegenprobe mit einem größeren Modell (Qwen3.5-9B Q4_K_M, die Fassung aus Davids Ollama, nur gelesen): 10 von 10 bei jeder Bitte, mit Änderungswunsch 5 von 5, keine falsche Behauptung.

Bei der ersten Messung brach ein Lauf mit Q4_K_M ab, weil das Messprogramm eine sofort folgende zweite Karte nicht erwartete. Es ist korrigiert, der Fall ist ganz neu gemessen.

## Was die App jetzt tut

1. „Try again.“ nach einem abgelehnten oder gescheiterten Bild gilt als klarer Auftrag. Antwortet das Modell nur mit Worten, bekommt es einmal den genauen Aufruf genannt. Kommt wieder keiner und der Nutzer hat nichts geändert, stellt LU denselben Aufruf selbst. Er läuft über Berechtigung, Prüfungen und Freigabe wie jeder andere.
2. Mit einem Änderungswunsch stellt LU den alten Aufruf nicht selbst, denn die Änderung ginge verloren. Dann steht da, dass nichts erzeugt wurde.
3. „Dein Bild ist fertig“ bleibt nur stehen, wenn etwas erzeugt wurde. Sonst ersetzt die App den Text durch „No picture was made …“ mit dem Weg über Create. Solange nichts feststeht, erscheint der Text im Agent-Ablauf auch während des Schreibens nicht.
4. Dasselbe Bild kommt nach einem Nein in derselben Antwort nicht noch einmal zur Freigabe.
5. „Try again.“ wird nicht mehr selbst als Bildbeschreibung benutzt.

## Grenzen

- Die Erkennung liest Englisch und Deutsch. In anderen Sprachen bleibt der Text stehen, und der ehrliche Satz steht darunter.
- Im einfachen Chat ohne Werkzeuge wird der Text erst am Ende ersetzt, während des Schreibens kann er kurz zu sehen sein.
- Das 9B-Modell schlägt nach einem Nein manchmal von sich aus ein anders beschriebenes Bild vor. Das kommt weiter zur Freigabe, denn es ist ein anderes Bild.
- Nicht geprüft: die gebaute App und ein echter Render.

## Nachmachen

`e2e/agent-live/media-after-no.bench.ts` (Aufruf im Kopf der Datei). Alle Läufe stehen in `kleines-modell-nach-ablehnen.json`, je Bitte: Aufruf ja oder nein, Zahl der Karten, Inhalt der Karte, Antwort (bis 300 Zeichen). Feste Fälle: `e2e/picture-after-no.spec.ts` und `src/lib/__tests__/media-owed.test.ts`.

Modell: `Qwen3-0.6B-Q8_0.gguf` aus `Qwen/Qwen3-0.6B-GGUF`, SHA-256 `9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031`. Q4_K_M ist daraus auf diesem Rechner umgerechnet.
