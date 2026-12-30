# GH #272 und #273: Seed bei Bildern vom Handy

Geprüft am 30.12.2026 auf `kandidat/319` (3b671c504).

## Was schon behoben war
Beide Meldungen sind vom 27.11.2026. Der Hauptweg (Create am Handy, „My computer“) ist seit **v3.1.4** behoben (Commit e76889db2):
- LU zieht den Seed einmal, gibt ihn der Engine und meldet ihn an beide Galerien.
- Ein gesetzter Seed geht mit „Use a random seed“ zurück auf Zufall.

Der Text von #272 beschreibt etwas anderes als sein Titel: fehlende LoRAs bei Aufträgen vom Handy. Auch das ist seit v3.1.4 da (81a1fbcf1).

## Was noch fehlte und jetzt behoben ist
| Stelle | Vorher | Ursache |
|---|---|---|
| Bild oder Clip aus dem Agent-Chat am Handy | kein Seed | `computer-agent.ts` schrieb fest 0, obwohl der Rechner ihn mitschickt |
| Galerie „On my computer“ am Handy | kein Seed | die Liste vom Rechner enthielt ihn nicht (`remote-create-lanes.ts`, `remote_create.rs`), das Handy schrieb 0 |
| Bearbeiten und Bild zu Bild auf dem Mac, Musik überall | „seed 0“ | `remote-create-runner.ts` zog den Seed hier nicht selbst |
| Freistellen und Vergrößern vom Handy, Galerie am Desktop | „seed 0“ | dem Eintrag fehlte das Werkzeug, erst daran erkennt die Anzeige, dass es keinen Seed gibt |
| Seed-Feld eines Cloud-Modells am Handy (#273) | kein Weg zurück auf Zufall | `SchemaFields.tsx` konnte den Wert nicht leeren |

Ein älterer Rechner schickt nichts mit. Dann zeigt das Handy keine Seed-Zeile, keine falsche 0.

## Belege
- Gegenprobe: mit dem alten Code sind 13 Tests rot, dazu der Rust-Test der Galerie.
- vitest 29.647 grün, `tsc -b` und eslint sauber. Rust 4142 grün, clippy sauber.
- Handy-Ansicht im Browser, `create` und `remote-create`: 248 grün, 5 übersprungen. Dabei läuft die echte Oberfläche über den verschlüsselten Kanal gegen einen nachgestellten Rechner.
- Bild `phone-seed-272-273.png`: links ein Bild aus der Galerie des Rechners mit Seed, Mitte und rechts das Seed-Feld gesetzt und wieder auf Zufall.

## Nicht geprüft, für die Beweis-Session
Kein Android-Emulator und kein echter Render.
1. Handy, Create, „My computer“, ein Bild ohne Seed. Der Seed am Handy, in der Desktop-Galerie und im KSampler (ComfyUI-Verlauf) ist derselbe.
2. Dasselbe Bild am Desktop mit diesem Seed, gleichem Modell, gleicher Größe und gleichen Schritten: gleiches Ergebnis.
3. Seed 42 setzen, rendern, „Use a random seed“, zweimal rendern: zwei verschiedene Seeds.
4. Agent-Chat am Handy: „draw a fox“, Bild in der Handy-Galerie öffnen, der Seed steht da.
5. Handy-Galerie, Reiter „On my computer“, ein am Desktop gemachtes Bild öffnen: Der Seed ist der vom Desktop. Dafür brauchen Handy und Rechner beide die neue Version.

## Bekannte Grenze
Bilder, die vor dem Update aus Chat oder Galerie auf das Handy kamen, behalten ihren Eintrag ohne Seed.

## Reihenfolge mit anderen PRs
PR 479 (Chat nach Create) fasst keine der Dateien hier an und lässt sich konfliktfrei zusammenführen. Aufträge vom Handy nimmt es ausdrücklich vom Ablegen in der Galerie aus (`generateMediaForRemote`, `fromChat = false`), es entstehen also keine doppelten Einträge. Die Reihenfolge ist frei. PR 439 teilt sich `remote-create-lanes.ts`, ebenfalls ohne Konflikt.
