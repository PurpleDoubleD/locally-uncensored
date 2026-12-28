# Ein Bild steht doppelt in der Galerie

Stand: 28.12.2026, Zweig `fix-400-galerie-doppelt`, Basis `kandidat/319` (3b671c504). Quelle: Discord #bug-reports, kein GitHub-Issue.

## Ursache, nachgestellt

LU erfährt auf zwei Wegen, dass ein Bild fertig ist: durch die Meldung von ComfyUI und durch eine eigene Nachfrage alle 10 Sekunden. Kommt die Meldung, während die Antwort auf die Nachfrage noch unterwegs ist, haben beide das Bild eingetragen.

- Das hängt nur vom Zeitpunkt ab, nicht von Modell oder Prompt. Ein Stapel von 8 stand mit 16 Einträgen da.
- Ohne die direkte Verbindung zu ComfyUI fragt LU jede Sekunde. Dauerte eine Antwort länger, liefen mehrere Fragen gleichzeitig, im Test ergab das 3 Einträge.
- Ein dritter Weg betrifft nur Unterordner: ComfyUI unter Windows schreibt `film\day1`, „Restore from the output folder“ schreibt `film/day1`. LU hielt das für zwei Dateien. Löschen des einen Eintrags nahm dem anderen dann die Datei weg.
- Beide Einträge löschen zu müssen war Absicht: Die Datei bleibt, solange ein Eintrag sie zeigt.

Ob genau dieser Ablauf bei den Meldern lief, zeigt nur ihr eigenes Log. Er passt zu allen Angaben.

## Änderung

- `useCreate.ts`: Wer den Lauf zuerst beendet, beendet ihn für alle. Es läuft nur eine Nachfrage zur Zeit. Nebenbei: Nach Cancel landet kein Bild mehr aus einer noch offenen Nachfrage in der Galerie.
- `gallery-file.ts` (neu): eine Regel, wann zwei Einträge dasselbe Bild sind. Gleiche Datei und gleicher Lauf (Prompt, Modell, Seed, Schritte, CFG, Größe), oder einer davon wurde aus der Datei wiederhergestellt.
- Beim Eintragen: Ein Bild, das schon da ist, kommt nicht noch einmal dazu.
- Beim Start: Vorhandene doppelte Einträge werden zusammengeführt. Ordner und Tags bleiben erhalten. War nur einer versteckt, ist der gemeinsame sichtbar. **Keine Datei wird gelöscht.**
- Löschen vergleicht Unterordner jetzt unabhängig von der Schreibweise.

Zwei verschiedene Läufe auf demselben Dateinamen (eigener Workflow, der überschreibt) bleiben zwei Einträge, weil sonst ein Prompt verloren ginge.

## Tests

| Was | alter Code | mit Fix |
|---|---|---|
| `useCreate-one-picture-one-entry.test.ts` und `gallery-one-entry-per-picture.test.ts` (neu) | 11 von 17 rot | 17 grün |
| `e2e/create-one-picture-one-entry.spec.ts` (neu, Chromium) | 2 von 3 rot | 3 grün |
| ganze Vitest-Reihe | | 29652 bestanden, 127 übersprungen, 0 Fehler |
| 15 Browsertests rund um Create | | grün |
| `tsc -b`, eslint, Kreisprüfung | | sauber |

![Links vorher, rechts nachher](galerie-doppelt.png)

Ein Lauf, die Fertigmeldung kommt während der Nachfrage. Links steht 500 doppelt, rechts einmal. ComfyUI ist im Test nachgebildet.

Nicht geprüft: die gebaute App und Windows.

## Absturz beim schnellen Löschen

**Belegt am Code:**
- In 3.1.8 und 3.1.9 lief das Löschen auf einem gemeinsam genutzten Arbeitsfaden (`gallery_files.rs`).
- Hat vorher die Rechtschreibprüfung (Rechtsklick auf ein Wort) oder UI Automation denselben Faden benutzt, bricht die Papierkorb-Bibliothek trash 5.2.9 dort hart ab (`windows.rs`, Zeile 344). Die fertige App endet bei jedem solchen Abbruch sofort (`panic = "abort"`).
- 4f1f5e580 gibt jedem Löschen einen frischen Faden. Damit ist dieser Weg zu. Der Test dazu (`a147`) lief in der ganzen Rust-Reihe am 28.12. mit.

**Passt zur Meldung:** Es braucht eine längere Sitzung, und viele schnelle Löschungen treffen eher einen benutzten Faden.

**Nicht belegt:** dass es bei den Meldern dieser Absturz war. Auf dem Mac gibt es diesen Windows-Teil nicht. Die Oberfläche allein ist es wohl nicht: 50 schnelle Löschungen mit sofortigem Klick auf das nächste Bild liefen im Browser ohne Fehler durch, auch auf dem alten Code. Diese Sitzung war kurz und hatte kleine Bilder.

**Rest:** Eine Stelle in derselben Bibliothek kann noch hart abbrechen, wenn Windows den Papierkorb-Dienst nicht hergibt (`windows.rs`, Zeile 95). Dafür gibt es keinen Hinweis in der Meldung.

### Für den Windows-Block

1. 3.1.9: Im Prompt ein falsch geschriebenes Wort rechts anklicken, sofort danach mehrere Bilder schnell löschen, mehrmals wiederholen. Erwartet: LU schließt sich irgendwann.
2. Dasselbe mit dem Kandidaten. Erwartet: kein Absturz, alle Dateien im Papierkorb.
3. Kandidat eine Stunde offen lassen, dann 30 Mal löschen und sofort das nächste Bild anklicken.
4. Stürzt er ab: Windows-Ereignisanzeige, Anwendung, Eintrag zu LU mit Ausnahmecode sichern.

## Antwortentwurf für den Discord

> found the double pictures. lu hears from comfyui that a picture is done and also checks on its own every few seconds, and when both happened at the same moment the picture got added twice. so it was pure timing, nothing you did. fixed for 4.0.0, and doubles you already have get merged into one when you start it, no file gets deleted. for the crash when deleting fast, i fixed one cause on windows for 4.0.0 that fits what you describe. if it still happens there please tell me if you are on windows and how long lu was open.
