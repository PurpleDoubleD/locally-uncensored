# Rechtes Panel 4.0.0: unabhängige Prüfung von PR 444

Stand 28.12.2026. Geprüft: Zweig `design-400-rechtes-panel`, Commit `42bc24ae1`. Fixes: Zweig `test-400-panel-pruefung`.

**Urteil: PR 444 allein ist nicht mergefähig. Mit den vier Commits dieses Zweigs ist er es auf dem Mac. Windows und Linux sind ungeprüft.**

Wie geprüft: gebaute Mac-App mit eigener Kennung und eigenem Datenordner, echte Tasten- und Mausereignisse ins Fenster, echte Shell, echte Dateien. Modell: Qwen3.5 9B aus dem lokalen Ollama, dazu ein nachgestelltes Modell für erzwungene Fälle.

## Behobene Fehler

Alle sieben steckten in PR 444. Für jeden gibt es einen Test, der vorher rot war. Bilder: `belege/panel-400-test/`, Name beginnt mit `fund-<Nr>`.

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

Die Aussage der Bau-Session „Tasten im Panel bleiben im Panel“ stimmte also nur, solange das Element mit der Tastatur stehen blieb.

## Offen, nicht eigenmächtig geändert

| | Was | Bild |
| --- | --- | --- |
| A | **Ungenutzte Fläche.** Wer das Panel einmal in einem Chat offen lässt, bekommt es in jedem neuen leeren Chat fast leer daneben. | `offen-a` |
| B | Im schmalen Fenster (unter 870 Pixel) liegt das Panel über dem Chat. Fragt der Agent dann nach einem Befehl, sagt das Panel nichts, der Lauf steht still. Enter löst dort nichts aus. | `offen-b` |
| C | Steht der Mauszeiger über den Dateien, wenn etwas zu entscheiden ankommt, rutscht der Inhalt nach oben weg. Sichtbar bleibt nur die Kopfzeile mit „Apply all“ oder „Approve and run“, beim Plan also ohne den Plantext. | `offen-c` |
| D | Alle Texte im Panel bleiben englisch, auch wenn LU auf Italienisch steht. | `offen-d` |
| E | Eine neue Textdatei steht bis zu dreimal untereinander: Changes, Results, Files. | `offen-e` |
| F | Ordner und offene Datei merken nicht, was die eigene Shell oder ein anderes Programm ändert, bis der Agent etwas tut oder man „Refresh“ drückt. | |
| G | Eine einmal geöffnete Vorschau lässt sich nicht mehr leeren (in PR 434 ging es mit einem X). Unten steht dann ihr Name, und ein laufender Server wird dort nicht angeboten. | |
| H | Ein Emoji im Terminal überdeckt das Leerzeichen dahinter. | `ok-terminal-emoji` |

Keine Elementblasen und keine Einstellungen im Panel gefunden.

## Zusammenspiel mit der Session „Enter auf Reject“

Der Fehler berührt das Panel: Fund 3 und 4 wurden erst durch das fensterweite Enter gefährlich. Die andere Session entfernt es ganz, das ist die Wurzel. Die Fixes hier bleiben trotzdem nötig, damit die Tastatur im Panel bleibt. Beide ändern `CodexConfirmDialog.tsx`, beim Zusammenführen gibt es dort einen Konflikt. Dann gilt deren Fassung (die Karte nimmt die Tastatur nie), `typesElsewhere` und `the-command-card-leaves-the-keys.test.tsx` entfallen oder werden angepasst.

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
| Dokumente hochladen und abfragen | ungeprüft (das Einbettungsmodell wurde nicht geladen) | |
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
| Plan-Modus mit echtem Modell | ungeprüft: Das Modell arbeitete statt eines Plans die vorige Aufgabe ab. | |
| Speicher und Last: 25-mal auf und zu bei laufender Ausgabe, danach `yes` | bestanden, 204 auf 207 MB, im Leerlauf unter 1 % | App |

## Rückschritt-Probe gegen PR 434

Alle Knöpfe, Beschriftungen und Backend-Aufrufe beider Fassungen verglichen. Dateien, Suche, Zeilensprung, Änderungen, Teile einzeln annehmen, Aufgaben, Freigabe des Plans, Terminal, Vorschau, Ergebnisse, Dokumente und Breite sind da. Es fehlt nur das Leeren der Vorschau (G).

## Testreihen

Auf dem letzten Stand dieses Zweigs:

| Lauf | Ergebnis |
| --- | --- |
| Vitest komplett | 29.757 bestanden, 127 übersprungen, 0 rot (vor den Fixes 29.746) |
| `cargo test --lib` | 4.147 bestanden, 52 übersprungen, 0 rot. Dieser Zweig ändert nichts an Rust. |
| Typprüfung, Lint | sauber |
| `right-panel.spec.ts` in Chromium und WebKit | 40 von 40, darunter vier neue Tests, vorher in beiden rot |
| Alle Bedientests der App in Chromium | 902 bestanden, 124 übersprungen, 0 rot. Sieben brauchen eine hier fehlende Browser-Fassung und liefen mit der vorhandenen nach (sechs bestanden, einer überspringt sich selbst). |
| Handy-Bau | läuft, ohne Terminal-Code |
| Probe-Merge mit `kandidat/319` | keine Konflikte |

### Der wackelnde Create-Test (`character-hub`, „one pill“)

Er ist nicht nur wacklig, er verdeckt **einen echten Fehler in Create**. 18 Wiederholungen: 14 rot. Ablauf: Figur Oma speichern, auf Bean wechseln, Swap öffnen, dann Motion. Auf der Bühne steht Bean, als Bild liegt aber wieder das Foto von Oma (`oma-01.jpg`), denn LU holt beim Wechsel das zuvor weggelegte Bild zurück. Motion würde mit dem falschen Gesicht laufen und Credits kosten.

Warum er manchmal grün ist: Im Test haben alle Figuren dasselbe 1-Pixel-Bild, und LU findet den Namen über den Bildinhalt. So entscheidet die Reihenfolge des Ladens, welcher Name erscheint. Mit eigenen Bildern je Figur ist er in 18 von 18 Läufen rot. Das hat nichts mit dem Panel zu tun und ist hier nicht geändert.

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

Auf keinem System geprüft: das Systemfenster der Freigabe-Wache beim Start eines Terminals (es hätte den Fokus gezogen) und die Bedienung mit einem Vorlese-Programm.
