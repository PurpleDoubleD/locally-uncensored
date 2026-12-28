# Galerie in Create bleibt bei 60 Einträgen stehen

Stand: 28.12.2026, Zweig `fix-400-galerie-60`, Basis `kandidat/319` (3b671c504). Quelle: Discord #bug-reports, kein GitHub-Issue.

## Ursache, bewiesen

Die Galerie startet eingeklappt. Die Zeile am Listenende, die beim Scrollen die nächsten 60 holt, gibt es dann noch nicht. Der Code suchte sie nur beim Start und wenn sich Ansicht, Anzahl oder Seite änderte. Aufklappen gehörte nicht dazu, also wurde sie nie beobachtet.

- **Es trifft jeden Start**, auch auf Image. Video oder Animate beim Schließen sind nicht der Grund.
- **Zufällig wirkt es**, weil jede Änderung der Anzahl oder Ansicht das Nachladen anstößt: ein neues Bild, Löschen, ein Ordner, ein Tag. Nach einem Neustart oder nach dem Verlassen von Create ist die Galerie wieder eingeklappt und der Fehler zurück.
- Der Code steht so seit 3.1.0 drin, auch in 3.1.9.

## Änderung

`CreatePanel.tsx`: Das Listenende ist jetzt ein Zustand. Sobald es erscheint, beginnt die Beobachtung, sobald es verschwindet, endet sie. Die Seiten zu 60 bleiben.

## Tests

| Was | alter Code | mit Fix |
|---|---|---|
| `galerie-60-nachladen.test.tsx` (neu, 4 Fälle) | 3 rot | grün |
| `e2e/create-gallery-pages.spec.ts` (neu, 5 Fälle, 240 Einträge, Chromium) | 60 von 240 bei Start auf Video und Image; hohes Fenster bleibt bei 60 | alle grün |
| ganze Vitest-Reihe | | 29639 bestanden, 127 übersprungen, 0 Fehler |
| `tsc -b`, eslint der geänderten Dateien | | sauber |

Die Browsertests decken ab: Start auf Video, Animate (kommt ohne Startbild als Video zurück) und Image, zugeklappt und wieder geöffnet, Reiterwechsel, höheres Fenster ohne Scrollen, 40 Einträge gelöscht. Der Fall mit dem Löschen war auch vorher grün, er ist eine Gegenprobe. Direkt nach dem Öffnen sind es weiter höchstens 120 Kacheln.

![Vorher und nachher, Start auf Video, 240 Einträge, ganz nach unten gescrollt](galerie-60.png)

Links vorher (60 von 240), rechts nachher (bis Eintrag 1).

Nicht geprüft: die gebaute App unter Windows, macOS und Linux. Der Rust-Teil ist im Browsertest nachgebildet.

## Nebenbefunde, nicht gebaut

**Ein Bild doppelt in der Galerie:** wahrscheinliche Ursache im Code gefunden, nicht nachgestellt. In `src/hooks/useCreate.ts` fragt eine Kontrolle alle 10 Sekunden nach, ob das Bild fertig ist. Kommt die Fertigmeldung von ComfyUI, während diese Frage noch läuft, tragen beide Wege dasselbe Bild ein. Nach `await getHistory(promptId)` im Heartbeat fehlt die Prüfung auf `completionHandled`. Das passt zu „eine Datei, zwei Einträge“.

**Absturz beim schnellen Löschen:** passt zu einem Fehler, der im Kandidaten schon behoben ist (4f1f5e580, 17.12.2026, `os_trash.rs`): Unter Windows konnte Löschen über einen schon benutzten Arbeitsfaden die ganze App beenden. In 3.1.8 und 3.1.9 fehlt der Fix. Dass es derselbe Absturz ist, ist nicht belegt.

## Antwortentwurf für den Discord

> found it, thank you both for the details. the gallery starts folded in, and when you opened it nothing was watching the end of the list, so it stopped at 60. it had nothing to do with video or animate, it happened on every start until you made or deleted something or switched a folder. thats why it felt random. its fixed for 4.0.0, the gallery now loads all the way down every time. your pictures were never gone.
