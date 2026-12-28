# Rechtes Panel 4.0.0: unabhängige Prüfung von PR 444, Runde 2

Stand 28.12.2026. Geprüft: `design-400-rechtes-panel` (`42bc24ae1`). Fixes: `test-400-panel-pruefung` (PR 446). Gemeinsamer Stand mit PR 445: `test-400-panel-mit-445`.

**Urteil: Mit PR 446 ist das Panel auf dem Mac fertig zum Mergen. Alle acht offenen Punkte aus Runde 1 sind behoben und in der gebauten App nachgeprüft. Zusammen mit PR 445 besteht jede Tasten- und Freigabe-Prüfung. Windows und Linux sind weiter ungeprüft.**

## Die acht Punkte

Je Punkt ein Test, der vorher rot war, und zwei Bilder (`r2-<Nr>-vorher`, `r2-<Nr>-nachher`).

| Nr | Jetzt | Commit |
| --- | --- | --- |
| 1 | Offen oder zu gilt je Chat. Ein neuer Chat startet immer zu, auch im Code-Tab. Der Schalter oben zeigt, wenn etwas wartet. | `3acdf1ed2` |
| 2 | Im schmalen Fenster klappt das Panel zu, sobald der Agent fragt. Bis zur Antwort lässt es sich nicht darüberlegen. | `3acdf1ed2` |
| 3 | Der Plantext steht fest neben „Approve and run“, egal wo Maus oder Bildlauf stehen. Klappt man den Text zu, ist auch der Knopf weg. | `db543331a`, `4ae147aac` |
| 4 | Alle Panel-Texte auf Englisch und Italienisch, mehr Sprachen hat die App nicht. Auch Fehlergründe von LU selbst. | `77fdbbb43`, `6a0e3c9c1`, `c6e82c3f0` |
| 5 | Ein neues Dokument steht nur noch unter „Results“, nicht mehr unter „Changes“. Der Dateibaum zeigt es weiter, er ist der Ordner. | `db543331a` |
| 6 | Was die eigene Shell anlegt oder löscht, erscheint von selbst, gemessen nach 1,6 Sekunden. | `3acdf1ed2` |
| 7 | Die Vorschau hat einen Knopf zum Leeren. | `db543331a` |
| 8 | Emoji belegen zwei Spalten, das Leerzeichen dahinter bleibt sichtbar. | `db543331a` |

## Neu gefunden und behoben

| Was passierte | Commit |
| --- | --- |
| **Ernst: Neben dem Panel verschwand der Senden-Knopf.** Im Agent-Chat bei Fenstern von 1200 bis 1400 Pixeln bis zu 118 Pixel außerhalb, im normalen Chat mit offenem Dokumente-Blatt fast ganz weg. Jetzt in allen Ansichten von 1000 bis 1700 Pixeln im Feld, schmal zeigt die Zeile nur noch Symbole. Der Fehler tritt nur im WebKit von macOS auf, deshalb belegt ihn die Messung in der App und kein roter Browsertest (`r2-9`). | `2eaf7aaa7`, `7961819a5` |
| Im niedrigen Fenster lief der Plantext in die Dateiliste. | `4ae147aac` |
| Scheitert der Download des Dokumente-Modells, verschwand das Angebot ohne ein Wort. Es nannte außerdem 274 MB, obwohl LU 84 MB lädt. | `ec46d21f1` |
| Enter auf derselben Vorschau-Adresse tat nichts, eine tote Seite blieb stehen. | `350ade394` |

## Zusammen mit PR 445 (eigener Zweig, eigener Draft-PR)

Konflikte wie abgesprochen gelöst: `allow_terminal` fragt über `crate::system_ask::system_yes`, `CodexConfirmDialog.tsx` ist die Fassung von 445, `ca-shots.spec.ts` kennt beide Knopfnamen. In der gebauten App mit echten Tasten: **24 von 24 bestanden**, unter anderem Enter, Esc und Leertaste auf Reject, auf dem Schalter, in der Shell, nach `exit`, gehaltenes Enter und Doppelklick bei zwei Fragen hintereinander.

**Systemfenster der Freigabe-Wache, einmal sichtbar geprüft:** „Don't open“ und „Don't run“ sind die blauen Standardknöpfe, also die, die Enter auslöst. Verschwindet das Fenster ohne Antwort, startet weder Terminal noch Befehl, und das Panel nennt den Grund. Nicht geprüft: ein echter Tastendruck und ein Klick auf „Open“ oder „Run“ dort. Das Fenster gehört macOS, und dafür fehlte die Bedienungshilfen-Freigabe.

## Nachgeholt

- **Plan-Modus mit echtem Modell (Qwen3.5 9B):** ändert nichts, zeigt den Plan, fragt nach „Approve and run“ wieder vor jedem Schritt. Die Datei war danach richtig geändert.
- **Dokumente:** TXT, Word und PDF hochgeladen, drei Fragen, drei richtige Antworten, Fundstellen im Panel. Ausgeschaltet kennt das Modell den Inhalt nicht. Nach einem Neustart sind sie noch da.

## Zur Kenntnis, nicht geändert

- Ein neues Dokument ist im Desktop-Chat zuerst **ausgeschaltet** („switched off“). Wer das übersieht, bekommt eine Antwort ohne Dokument. Am Handy schaltet LU es von selbst ein. Empfehlung: am Desktop genauso.
- Beendet man LU, während das Systemfenster der Wache offen ist, bleibt es auf dem Bildschirm stehen. Es bewirkt nichts mehr.
- Fehlergründe des Betriebssystems selbst (zum Beispiel „Permission denied“) bleiben englisch.
- Beim Dokumente-Test hat die Test-App ihr Einbettungsmodell geladen (nomic, 84 MB, offizielle Quelle, Prüfsumme stimmt). Ich hatte erwartet, dass mein Ersatzserver den Klick abfängt. Die Datei lag nur im Ordner der Test-App und ist gelöscht.

- **`kandidat/319` hat seit dem Umbau der Einstellungen (PR 382) vier rote Browsertests** rund um Memory-Export, Import und Remote. Ob nur die Tests veraltet sind oder die Funktion fehlt, ist nicht untersucht.

## Runde 1: behobene Fehler

Alle sieben steckten in PR 444. Bilder: `fund-<Nr>`.

| Nr | Schwere | Was passierte | Schritte | Commit |
| --- | --- | --- | --- | --- |
| 1 | ernst | Chattext lief als Befehl in der Shell | Terminal offen, Panel zuklappen, im Chat tippen. Wartet dann ein Plan, öffnet sich das Panel von selbst und zog die Tastatur in die Shell. Auch ein Chatwechsel zog sie dorthin. | `0cc1ae57f` |
| 2 | mittel | Zeichenmüll wie `1;2c;1R` am Prompt | Ein Programm fragt das Terminal ab (vim, fish). Danach tippte jedes Auf- und Zuklappen die alte Antwort noch einmal ein. | `0cc1ae57f` |
| 3 | ernst | Enter auf dem Panel-Schalter oben rechts führte den wartenden Agent-Befehl aus | Agent-Chat, Befehl wartet, Schalter mit Tab ansteuern, Enter. Das Panel klappte dabei nicht einmal. | `0cc1ae57f` |
| 4 | ernst | `exit` und noch ein Enter im Terminal führten den wartenden Agent-Befehl aus | Endet die Shell oder verschwindet ein Knopf, fiel die Tastatur aus dem Panel heraus. Dasselbe bei „End this terminal“ per Tastatur. | `0cc1ae57f` |
| 5 | mittel | Die App stand 7 bis 8 Sekunden still | Der Agent schreibt eine neue Datei mit 20.000 Zeilen, Vergleich öffnen oder „Apply“. Jetzt 0,4 Sekunden, der Rest kommt in Schritten. | `3343c5371` |
| 6 | klein | „Preview failed“ ohne Grund | Offene Datei wird gelöscht oder umbenannt, oder der Chat nennt eine Datei, die es nicht gibt. Jetzt steht der Grund da. | `9e6fc6681` |
| 7 | klein | Sprung zu einer Zeile hinter der Kürzung landete stumm am Dateianfang | `gross.ts:50000` bei 60.000 Zeilen. Jetzt sagt es eine Zeile. | `9e6fc6681` |

Dazu behoben, im Code gefunden: Ein Server aus einer beendeten Shell wurde unten weiter angeboten (`0e43d88af`).

## Geprüfte Punkte

„App“ heißt: in der gebauten Mac-App. „Bedientest“ heißt: in Chromium und WebKit mit nachgestelltem Rechner.

| Punkt | Ergebnis | Wo |
| --- | --- | --- |
| Leer: kein Chat, kein Ordner, kein Agent, keine Datei, Terminal ohne Chat, Vorschau ohne Seite | bestanden | App |
| 700 Dateien in einem Ordner (Hinweis auf die Grenze 500), tiefer Baum, Name mit 200 Zeichen, Umlaute, Emoji, HTML im Dateinamen | bestanden | App |
| Leere Datei, Bild, Binärdatei, als Text getarnte Binärdatei, HTML mit und ohne Skripte, Markdown | bestanden | App |
| Datei mit 60.000 Zeilen, Datei mit einer Zeile von 2,4 MB | bestanden, unter 1 s | App |
| Vergleich mit 20.000 Zeilen | Fund 5, behoben | App |
| Offene Datei gelöscht, wiederhergestellt, umbenannt | Fund 6, behoben | App |
| Datei außerhalb des Ordners | bestanden, wird verweigert | App |
| Drei Änderungen zugleich: eine ablehnen, eine annehmen, Rest ablehnen | bestanden, auf der Platte geprüft | App |
| Freigabe bei zugeklapptem Panel: „3 waiting“, Leiste im Chat, Review | bestanden | App |
| Plan: wartet, verwerfen, freigeben, Modus danach | bestanden | App, nachgestelltes Modell |
| Aufgaben: Plan mit 15 Schritten, Hintergrundbefehle, Fehlercodes, Stopp | bestanden, keine Prozesse übrig | App |
| Hintergrund-Agenten, andere Chats, Stopp | bestanden | Bedientest |
| Ergebnisse: Dokumente | bestanden | App |
| Ergebnisse: Bilder und Videos | bestanden | Bedientest |
| Dokumente-Blatt: leer, Hinweis auf fehlendes Modell | bestanden | App |
| Dokumente hochladen und abfragen: TXT, Word, PDF, falsche Dateiart, aus, entfernen, Neustart | bestanden | App, echtes Modell |
| Vorschau: laufender Server, Server weg, fremde Adresse, Seite aus dem Chat ohne Netz | bestanden | App |
| Blatt offen bei Chatwechsel, Moduswechsel, Wechsel zu Create, Models, Settings | bestanden | App |
| Terminal: Farben, Umlaute, Strg+C bei einem langen Befehl, `yes` 12 s, mehrere Sitzungen, Größe ändern | bestanden | App |
| Terminal ohne Klick: startet nie von selbst | bestanden | App, Code gelesen |
| Terminal zeichnet neu, Tastatur im Terminal | Fund 1 und 2, behoben | App |
| Neustart: Breite, Höhe, Faltung, offen oder zu bleiben. Blatt beginnt beim Überblick. | bestanden | App |
| Beenden mit laufender Shell: keine Prozesse übrig | bestanden | App |
| Fenster 520, 700, 860, 1000, 1400 und 2400 Pixel | bestanden, nichts ragt heraus | App |
| Breite des Panels und Höhe des Terminals ziehen, Grenzen | bestanden | App |
| Hell und dunkel | bestanden | App |
| Tastatur allein: Tab, Pfeile, Enter, Esc, Cmd+J, jeder Knopf hat einen Namen | bestanden | App |
| Enter und Esc im Panel, im Terminal, auf dem Schalter, nach Verschwinden des Knopfs, bei wartendem Agent-Befehl | Fund 3 und 4, behoben | App, Bedientest |
| Ablehnen im Chat, während das Panel offen ist: Befehl läuft nicht | bestanden | App |
| Echtes Modell: Datei schreiben, ändern, Befehl mit Karte, „No“, Änderung anwenden | bestanden | App |
| Plan-Modus mit echtem Modell | bestanden | App |
| Eigene Shell ändert Dateien, Emoji, Vorschau leeren, Panel je Chat, Italienisch | bestanden | App |
| Systemfenster der Freigabe-Wache | Aussehen, Standardknopf und Schließen bestanden | App |
| Speicher und Last: 25-mal auf und zu bei laufender Ausgabe, danach `yes` | bestanden, 204 auf 207 MB, im Leerlauf unter 1 % | App |

## Rückschritt-Probe

Der Prüfplan lief am Ende noch einmal in der gebauten App, auf dem gemeinsamen Stand mit PR 445: Dateien, Vergleich und Freigaben 29 von 29, Vorschau, Terminal, Fenster, Tastatur und Neustart 30 von 30, Tasten und Freigaben 24 von 24, die übrigen Punkte und Fund 1 und 2 8 von 8, dazu die acht Punkte oben und das echte Modell. Bilder, Videos und Hintergrund-Agenten wie in Runde 1 im Bedientest. Gegen PR 434 fehlt nichts mehr.

## Testreihen

| Lauf | PR 446 | mit PR 445 |
| --- | --- | --- |
| Vitest komplett | 29.829 bestanden, 127 übersprungen, 0 rot | 29.825 bestanden, 127 übersprungen, 0 rot |
| Alle Bedientests in Chromium | 902 bestanden, 123 übersprungen, 0 rot. Sieben brauchen eine hier fehlende Browser-Fassung und liefen mit der vorhandenen nach (sechs bestanden, einer überspringt sich selbst). | 917 bestanden, 123 übersprungen, dieselben sieben liefen nach. **Vier rot, nicht von hier:** `memory-import-dedupe`, `memory-import-history` und zwei in `remote-memory`. Drei davon habe ich auf `kandidat/319` (`3b671c504`) allein nachgestellt, sie sind auch dort rot. |
| `right-panel.spec.ts` in WebKit | 26 von 26 | 28 von 28 |
| `cargo test --lib` | keine Rust-Änderung | 4.150 bestanden, 52 übersprungen, 0 rot |
| Typprüfung, Lint | sauber | sauber |
| Handy-Bau | | läuft, die Terminal-Bibliothek ist nicht enthalten |
| Probe-Merge mit `kandidat/319` | keine Konflikte | keine Konflikte |

Unter Volllast brachen einzelne Unit-Tests an ihrer Zeitgrenze ab. Die Zahlen oben sind der ruhige Gesamtlauf.

### Der wackelnde Create-Test (`character-hub`, „one pill“)

Er ist nicht nur wacklig, er verdeckt **einen echten Fehler in Create**. 18 Wiederholungen: 14 rot. Ablauf: Figur Oma speichern, auf Bean wechseln, Swap öffnen, dann Motion. Auf der Bühne steht Bean, als Bild liegt aber wieder das Foto von Oma (`oma-01.jpg`), denn LU holt beim Wechsel das zuvor weggelegte Bild zurück. Motion würde mit dem falschen Gesicht laufen und Credits kosten.

Warum er manchmal grün ist: Im Test haben alle Figuren dasselbe 1-Pixel-Bild, und LU findet den Namen über den Bildinhalt. So entscheidet die Reihenfolge des Ladens, welcher Name erscheint. Mit eigenen Bildern je Figur ist er in 18 von 18 Läufen rot. Das hat nichts mit dem Panel zu tun und wird getrennt vergeben.

## Ungeprüft: Windows und Linux

Dort ist in der echten App zu prüfen:

1. Terminal starten: PowerShell auf Windows, die eigene Shell auf Linux, richtiger Ordner, Umlaute, Farben.
2. Strg+C, Strg+D, `exit`, neu starten. Nach dem Beenden von LU bleibt kein `powershell`, `conhost` oder Shell-Prozess übrig.
3. Strg+J klappt das Panel aus der Shell heraus, Strg+L, E, K und N gehen an die Shell.
4. Fund 1 bis 4 nachstellen: Chat tippen, während sich das Panel öffnet; `exit` und Enter bei wartendem Agent-Befehl; Enter auf dem Schalter.
5. Pfade mit Laufwerk und Rückstrich, auch mit anderer Groß- und Kleinschreibung: Markierung geänderter Dateien im Baum, Klick auf `src\app.ts:12`.
6. Feste Rollbalken im Panel, Terminal und Vergleich.
7. Bildschirm mit 125 und 150 %: Ziehen an Panel und Terminal folgt dem Zeiger.
8. Vorschau von `http://localhost:<Port>`.
9. Linux: AppImage und Paket, Wayland und X11, Terminal mit fish.

Auf keinem System geprüft: die Bedienung mit einem Vorlese-Programm.
