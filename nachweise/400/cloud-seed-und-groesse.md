# Seed bei Cloud-Ergebnissen und Größe bei Handy-Bildern

Stand 30.12.2026, Zweig `fix-400-cloud-seed-size`, baut auf PR 481 auf. Alle Cloud-Läufe gegen einen nachgestellten Server, nichts wurde gebucht.

## 1. Der Seed

**Nachgestellt:** Seed 42 im Modell gesetzt, die 42 ging zum Server, unter dem Bild stand 703562841.

**Ursache:** `useCloudCreate.ts` würfelte für die Galerie eine eigene Zahl, die nie gesendet wurde. Dasselbe passierte bei Läufen, die gar keinen Seed haben (Lippen, Bewegung, Verlängern).

**Jetzt gibt es eine Regel (`src/lib/render/cloud-seed.ts`):**
- Ein gesetzter Seed geht zum Server und steht unter dem Ergebnis.
- Ist keiner gesetzt, würfelt LU einen, schickt ihn mit und zeigt ihn. So machen es die klassischen Modelle seit #110.
- Bei mehreren Bildern zählt LU je Bild eins hoch, genau wie der Server.
- Kennt das Modell keinen Seed, geht keiner mit, es wird keiner gezeigt, und das Feld fehlt.
- Midjourney: Steht `--seed 77` im Prompt, gilt der. Der Server lehnt sonst wegen zweier verschiedener Seeds ab.
- Wird dieselbe Buchung ein zweites Mal gesendet, nennt LU denselben Seed.

Gilt für Create, Presets (Desktop und Handy), Swap Character, 3D aus Text und Create im Chat. Musik auf ACE-Step bekommt den Seed jetzt auch, vorher ging er verloren.

**Was der Server tut (Web-Repo nur gelesen, Stand 22f6f3a0d, nichts geändert):**
- Er nimmt `studio_options.seed` an, wo das Modell das Feld hat, und zählt ihn je Bild hoch (`job-count.ts`).
- Er gibt ihn **nicht zurück**: Die Auftragsliste nennt nur `params.seed`, nicht `studio_options.seed`, und nach dem Lauf leert der Worker die Angaben. Deshalb liest LU den Seed aus dem, was es gesendet hat. Ein Ergebnis, das LU nicht selbst gesendet hat, bleibt ohne Seed.
- Ob der Anbieter hinter dem Server den Seed wirklich einhält, zeigt nur ein bezahlter Lauf.

## 2. Die Größe

**Ursache:** Setzt das Handy keine Größe, legte `remote-create-runner.ts` den Eintrag mit 0×0 an. Die Bühne berichtigte das erst, wenn das Bild dort geladen war. Bis dahin fehlte die Größe auch in den Einstellungen und beim Kopieren.

**Jetzt:** Rust liest die Größe beim Abschluss aus der Datei, LU trägt sie sofort ein. Das stimmt auch bei Bearbeiten und Vergrößern, wo die gewählte Größe nicht die des Ergebnisses ist. Ist eine Größe unbekannt, steht keine da statt 0×0.

**Grenze:** Bei Clips kennt Rust die Größe nicht. Sie erscheint wie bisher, sobald der Clip geöffnet wird, davor steht jetzt nichts statt 0×0.

## Tests
- Vor dem Fix rot: 7 von 8 Cloud-Fällen (der achte war schon richtig) und alle 3 zur Größe.
- vitest 29.680 grün, `tsc -b` und eslint sauber. Rust unverändert.
- Oberfläche: neuer Lauf `e2e/cloud-seed.spec.ts` und die verwandten Create-Tests, 34 grün, 4 übersprungen. Dazu am Handy Presets und Modell-Einstellungen. Bild: `cloud-seed.png`.

## Nicht geprüft (Beweis-Session)
1. Ein bezahlter Cloud-Lauf: zweimal dasselbe Modell mit demselben Seed und Prompt, gleiches Bild.
2. Ein echtes Handy: Bild ohne Größe, die Desktop-Galerie zeigt sofort die echte.

## Alte Einträge
Cloud-Ergebnisse von vor dem Update behalten ihre falsche Zahl. Sie sieht aus wie eine echte und lässt sich nicht erkennen.

## Reihenfolge
PR 481, dann dieser. PR 481 ist hier enthalten.
