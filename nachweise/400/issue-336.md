# Issue #336 (und #341): weiße Rollbalken im leeren Textfeld auf macOS

## Ursache
LU vergrößert seine Oberfläche mit Zoom 1,15, und WebKit von macOS 27 macht den Platzhalter eines leeren Textfelds dabei um diesen Faktor zu breit (763 statt 663 px). Sind Rollbalken dauerhaft eingeblendet, entsteht deshalb ein waagerechter Balken, der 11 der 19 px Feldhöhe belegt, den Platzhalter verdeckt und den senkrechten Balken nach sich zieht.

## Was schon da war, was neu ist
- v3.1.7 (e784b7fe0) und `kandidat/319` (e69a5e93b) schalteten nur den **senkrechten** Balken ab. Der Fehler war damals nicht nachgestellt worden.
- **Der waagerechte Balken blieb.** Der Platzhalter war auch mit dem bisherigen Kandidaten noch verdeckt.
- Neu: eine Regel in `src/index.css`, `textarea { overflow-x: hidden }`. Sie gilt für alle Textfelder der Desktop-App. Getippter Text bricht an der richtigen Breite um, es geht nichts verloren. Langer Text rollt weiter senkrecht.

## Messung (27.12.2026, Mac mit macOS 26.3.1)
Gebaute Oberfläche mit nachgebildetem Rust-Teil in einem eigenen WKWebView. „Immer einblenden“ galt nur für diesen Prozess. WebKit 27.2 kam aus der Playwright-Fassung (webkit-2388). Balkendicke im leeren Feld, senkrecht / waagerecht in px; Chat, Code, Create Bild, Video und Musik waren jeweils gleich:

| Stand | WebKit 27.2, immer, dunkel | WebKit 27.2, immer, hell |
|---|---|---|
| v3.1.6 | 11 / 11 | 11 / 11 |
| v3.1.9 (veröffentlicht) | 0 / 11 | nicht gemessen, Lauf brach zweimal ab |
| `kandidat/319` (60adbc840) | 0 / 11 | 0 / 11 |
| mit diesem Fix | 0 / 0 | 0 / 0 |

Mit Fix ebenfalls 0 / 0: WebKit 27.2 „beim Scrollen“ (dunkel), WebKit von macOS 26.3 „immer“ (dunkel) und „beim Scrollen“ (hell). Gegenprobe mit 40 Zeilen Text: das Feld rollt, senkrechter Balken 11 px, waagerecht 0.

Mit dem WebKit von macOS 26.3 zeigt auch v3.1.6 bei Zoom 1,15 keinen Balken. Ein Test nur dort beweist also nichts.

Bilder, Spalten v3.1.6 | bisheriger Kandidat | mit Fix; Zeilen Chat, Code, Create Bild, Create Video:
![dunkel](issue-336-dark.png)
![hell](issue-336-light.png)

## Nachstellen
1. Systemeinstellungen, Erscheinungsbild, „Rollbalken einblenden“: Immer. LU neu starten.
2. Cloud aus, Chat öffnen, Feld leer lassen. Danach Code, Create Bild, Create Video.
3. Vorher: Platzhalter unten abgeschnitten, Balken im Feld. Nachher: Platzhalter ganz lesbar, kein Balken.

## Tests
- `src/lib/__tests__/every-textarea-has-the-scrollbar-fix-336.test.tsx`: neuer Fall, ohne die CSS-Regel rot, mit ihr grün.
- `e2e/eingabefeld-ohne-rollbalken.spec.ts`: verlangt jetzt auch `overflow-x: hidden`. Grün in Chromium und WebKit.
- Die Tests sichern die Regel ab. Den Balken selbst zeigt Playwright nicht, weil es Rollbalken ausblendet.
- Ganze vitest-Reihe, `tsc -b`, eslint der geänderten Testdateien: grün.

## Prüfung im echten Build
**Braucht einen Mac mit macOS 27.** Auf macOS 26 tritt der Fehler nicht auf.
1. „Rollbalken einblenden: Immer“, v4.0.0 starten, Cloud aus.
2. Leeres Feld in Chat, Code, Create Bild, Video und Musik (auch das Feld für den Liedtext), je dunkel und hell: Platzhalter ganz lesbar, kein Balken.
3. Chat: langen Absatz einfügen, nichts ist rechts abgeschnitten. Etwa 40 Zeilen einfügen: nur rechts ein Balken, das Feld rollt. Text löschen: Balken weg.
4. Dasselbe mit „Beim Scrollen“.
5. Gegenprobe auf demselben Mac mit v3.1.9: der Platzhalter muss dort noch verdeckt sein. Sonst passt der Aufbau nicht.

## Restzweifel
- Nicht in der fertigen App auf macOS 27 geprüft. Gemessen wurde mit WebKit 27.2 von Playwright auf macOS 26.
- Die Aufnahmen zeigen den verdeckten Streifen, aber nicht die weiße Farbe des Balkens.
- Die Bildanhänge beider Issues wurden nicht geöffnet. #341 nennt nur „App öffnen“, Chat, macOS und Balken im Eingabefeld. Das passt genau zu diesem Fehler, die Version fehlt aber. Vor dem Schließen einmal auf das Bild schauen.

## Antwortentwurf #336
> thanks for the detailed report, it helped me a lot. i found the real cause. on macos 27 the placeholder text was treated as wider than the field, so a sideways scrollbar showed up and covered it. my first fix in 3.1.7 only removed one of the two bars. in 4.0.0 both are gone in chat, code and create, and long text still scrolls normally.

## Antwortentwurf #341
> thanks for reporting this. those bars were not supposed to be there. on macos 27 the empty field got scrollbars it did not need and they covered the text. in 4.0.0 they are gone, and you only see one when your text is really longer than the field.
