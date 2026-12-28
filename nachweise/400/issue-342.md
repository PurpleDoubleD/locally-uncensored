# Issue 342: Cmd+, öffnet die Einstellungen nicht (macOS)

**Ergebnis: auf `kandidat/319` schon behoben, am 27.12.2026 in einer echten Mac-App nachgewiesen. Kein neuer Programmcode in diesem Zweig.**

## Ursache
Die App kannte die Taste Cmd+, nicht, weder in der Oberfläche noch in der Mac-Menüleiste. LU nutzte das Standardmenü von Tauri, und dort fehlt unter dem App-Namen der Eintrag „Settings…“.

## Was geändert wurde (schon im Kandidaten)
| Commit | Inhalt | Veröffentlicht |
|---|---|---|
| `e3770cda1` | Cmd+, (Windows, Linux: Ctrl+,) öffnet die Einstellungen, solange die Oberfläche die Tasten bekommt | seit v3.1.8 |
| `8c82fb50f` | „Settings…“ mit ⌘, im App-Menü nach „About“; holt auch ein geschlossenes Fenster zurück | noch nicht, kommt mit v4.0.0 |

Dateien: `src-tauri/src/app_menu.rs`, `src-tauri/src/lib.rs`, `src/hooks/useAppMenu.ts`, `src/hooks/useKeyboardShortcuts.ts`, `src/components/layout/AppShell.tsx`.

## Nachstellen, vorher und nachher
Zwei Debug-Apps vom Stand `60adbc840` mit eigener Test-Kennung und eigenem Datenordner. „Vorher“ ist derselbe Stand, nur Taste, Menü und Menü-Empfänger entfernt. Cmd+, ging als Tastenereignis in die Ereignisschlange der App und lief von dort den normalen Weg von AppKit.

| Prüfung | vorher | nachher |
|---|---|---|
| App-Menü | kein „Settings…“ | About, Linie, **Settings… ⌘,**, Linie, Services … |
| Cmd+, mit Cursor im Chatfeld | bleibt im Chat | Einstellungen offen |
| Klick auf „Settings…“ | Eintrag fehlt | Einstellungen offen |
| Fenster geschlossen, dann Cmd+, | bleibt zu | Fenster kommt zurück, Einstellungen offen |

### Gegenprobe mit dem veröffentlichten Stand v3.1.9
Dieselbe Art Test-App, gebaut vom Tag `v3.1.9`. Einzige Abweichung: die Oberfläche wurde mit den etwas neueren Paketen des Kandidaten gebaut (3D-Ansicht, Word-Import, Bauwerkzeuge).

| Prüfung | v3.1.9 |
|---|---|
| Cmd+, mit Cursor im Chatfeld | Einstellungen offen |
| Cmd+, ohne Cursor in einem Feld | Einstellungen offen |
| App-Menü | kein „Settings…“ |
| Fenster geschlossen, dann Cmd+, | bleibt zu |

Der gemeldete Fehler ist also schon in v3.1.9 weg. v4.0.0 ergänzt den Menüeintrag und den Fall mit geschlossenem Fenster.

## Tests, die es absichern
- `src/hooks/__tests__/cmd-comma-opens-settings.test.ts`
- `src/hooks/__tests__/mac-menu-settings-342.test.ts`
- `src/hooks/__tests__/shortcut-labels-mac.test.ts`
- `src-tauri/src/app_menu.rs`, drei Tests (`cargo test --lib app_menu`)

Mit Fix: 30 von 30 Oberflächentests und 3 von 3 Rust-Tests grün. Ohne Fix: 6 der 30 Oberflächentests rot, in allen drei Dateien. Ein weiterer Test war deshalb nicht nötig.

## Was die Beweis-Session im echten Build prüfen muss (Mac)
1. App starten, Ersteinrichtung abschließen, ins Chatfeld klicken, auf der **echten Tastatur** Cmd+, drücken: Einstellungen offen, kein Komma im Feld.
2. Menüleiste, „LU“ öffnen: „Settings…“ mit ⌘, steht direkt nach „About LU“. Anklicken: Einstellungen offen.
3. Fenster mit dem roten Knopf schließen, LU bleibt dabei die aktive App. Cmd+, drücken: Das Fenster kommt mit den Einstellungen zurück.
4. Windows und Linux: Ctrl+, öffnet die Einstellungen. Dort nur durch Tests belegt, nicht in einer echten App.

## Offene Restzweifel
- Kein Druck auf der echten Tastatur. Ein zweiter Versuch, die Taste über das System an die App zu schicken (`CGEventPostToPid`), kam in beiden Apps nicht an und sagt deshalb nichts aus. Punkt 1 oben schließt die Lücke.
- Geprüft wurde ein Debug-Build, nicht das signierte Paket.
- Nicht geprüft: Cmd+, während der Ersteinrichtung.
- Die Einstellungen öffnen im selben Fenster, nicht in einem eigenen wie bei vielen Mac-Apps. Das Issue wünscht sich allgemein ein Aussehen „like every other macos app“; dieser Teil ist Geschmack und bleibt so.

## Antwortentwurf für das Issue (nicht gesendet)
> hey, thanks for the report, you were right. cmd + , did nothing in lu. since 3.1.8 it opens the settings. in 4.0.0 i also added settings… to the lu menu at the top of the screen, right after about, with the same shortcut, so you find it where every mac app has it. it even works when you closed the window, lu brings it back with the settings open. the settings still open inside the main window and not in a window of their own.
