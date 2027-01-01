# A217 (Issue #498): Scene lehnt ein gutes Video ab, Ziehen geht an vielen Stellen nicht

Gemeldet am 01.01.2027 für 3.1.9 auf Ubuntu 26.04. Der Anhang des Issues wurde nicht geöffnet.

## Ursachen

1. **Video abgelehnt.** Scene fragte das Fenster nach Länge und Größe. Das braucht dafür den passenden Decoder, unter Linux fehlt er im AppImage und oft auch im System. 3.1.9 kannte keinen Ausweg, `kandidat/319` nur den über ffmpeg oder ComfyUI.
2. **Kein Weg zum nächsten Video.** Die Bühne hatte mit einem Video darauf weder Knopf noch Ablage. Es blieb nur das kleine Filmsymbol im Eingabefenster. Bei Swap blieb „Reading the first frame…“ für immer stehen.
3. **Ziehen.** Zwei Gründe:
   - Die meisten Stellen nahmen Dateien nur über den Dateidialog.
   - Linux: WebKitGTK meldet der Seite die Ablage, die Datei kann dabei fehlen (A62).

## Lösung

- `src/lib/clip-header.ts` liest Länge und Größe aus dem Kopf der Datei (MP4, MOV, WebM), ohne Decoder, auf jedem System. Sagt der Kopf nichts, fragt LU wie bisher das Fenster und dann ffmpeg oder ComfyUI (PR 460). Gilt für Scene, Swap, Motion und den Preis.
- Das erste Bild braucht weiter einen Decoder: Fenster, ffmpeg, ComfyUI. Fehlt alles, läuft Scene trotzdem.
- Scene: „Choose another video“ und „Remove“ auf der Bühne, die ganze Bühne nimmt eine Datei. Swap sagt, dass das Bild nicht lesbar ist, und bietet „Try again“ und „Use another video“.
- `src/lib/file-drop.ts`: Eine Stelle trägt nur noch die Marke `data-file-drop`. Die Datei geht in dasselbe Feld wie beim Dateidialog. Daneben abgelegte Dateien werden abgewiesen.
- Linux: `linux_drop.rs` hört bei GTK mit, `dropped_files.rs` gibt genau die Dateien der letzten Ablage einmal heraus. Die Seite nennt nie einen Pfad. `src/lib/linux-file-drop.ts` schickt die Ablage mit den Dateien noch einmal.

## Stellen für Bild und Video

| Stelle | vorher | jetzt |
|---|---|---|
| Scene, leer | ja | ja, ganze Bühne |
| Scene mit Video, auch nach Fehlschlag | nein | ja |
| Scene, eigenes erstes Bild | ja | ja, ein Video dort wird die Szene |
| Edit, Animate, Cutout, Enhance, 3D: leeres Feld | ja | ja, auch daneben |
| dieselben mit Bild darauf | nur mit Liste mehrerer Bilder | ja, ersetzt das Bild |
| neben einem fertigen Ergebnis | nein | ja |
| Referenzen, Endbild | ja | ja |
| Swap: Video und Foto | nein | ja |
| Motion, Talk: Video und Foto | nein | ja |
| Neuer Charakter, Trainingsfotos | ja | ja |
| 3D: Video | nein | ja |
| 3D: Bild je Seite | nein | ja |
| Extend auf dem Rechner | nein | ja |
| Sound: Ton zum Video | nein | ja |
| Workflow-Eingänge, Presets | nein | ja |
| Eingabefenster (Scene, Swap, Motion) | nein | ja |
| Chat-Eingabe | ja, unter Linux ohne Datei | ja |
| Chat-Hintergrund, Charakterkarte, Profilbild | nein | ja |
| LU neben jeder Stelle | Datei blieb dem Fenster überlassen | abgewiesen |

Extend in der Cloud nimmt nur Videos aus der Galerie, dort gibt es kein Dateifeld. Reine Tonfelder (Stimme, Musik-Vorlage) sind unverändert.

## Geprüft

- Kopf gegen ffprobe: 13 Videos (H.264, HEVC, ProRes, AV1, MPEG-4, VP8, VP9, gedreht, nicht quadratische Pixel, Ton zuerst). 11 stimmen, bei zweien (in Stücken geschrieben, ohne Länge) schweigt der Kopf und der alte Weg greift. Beschädigte Dateien enden ohne Fehler.
- Browsertests in Chromium mit zwei Videos, deren Bild es nicht lesen kann: eines lädt ohne Bild, eines endet im Fehler wie unter Linux. Von 15 neuen Tests liefen 13 auch ohne den Fix, alle 13 rot. Einzeln nachgestellt sind Scene, Animate, Swap, Motion, 3D-Video, Extend, Profilbild und Chat. Die übrigen Stellen der Tabelle tragen dieselbe Marke, ein Test wacht darüber.
- Das Ziehen auch als echter Browser-Vorgang: mit Datei von der Platte, und für Linux mit Adresse ohne Datei.
- WebKit (Playwright, Mac): dieselben Abläufe grün. Zwei Tests passen dort nicht, weil WebKit auf dem Mac das Testvideo nicht abweist.
- Linux-Code: Typprüfung und clippy für x86_64-unknown-linux-gnu, Logik in Rust-Tests, dazu der Lauf unten.
- Ganze Reihen: 29.656 Modultests und 4.156 Rust-Tests grün, 896 Browsertests grün. 4 Browsertests sind rot (`memory-import-dedupe`, `memory-import-history`, zweimal `remote-memory`), ohne diese Änderung genauso.

## Auf echtem Linux (01.01.2027)

Mietserver mit Ubuntu 26.04.1, virtueller Bildschirm, Ersatzdienst für ComfyUI. Gezogen wurde mit echter Mausbewegung, aus einem kleinen GTK-Fenster und aus dem echten Dateimanager Nautilus. Testvideo: H.264, das dieses Fenster nicht abspielen kann. Gebaut im Trockenlauf des Release-Workflows: [Lauf 1](https://github.com/PurpleDoubleD/locally-uncensored/actions/runs/53194307693) (Stand `a6a2a191c`), [Lauf 2](https://github.com/PurpleDoubleD/locally-uncensored/actions/runs/53200572159) (Endstand des Codes).

| Prüfung | v3.1.9 | neuer Bau |
|---|---|---|
| Scene, Video per Dialog | „This video could not be read.“, kein Weg weiter | angenommen, 5,0 s, 16:9, erstes Bild über ffmpeg |
| Scene, Video ziehen | nichts passiert | angenommen (X11, Wayland, XWayland) |
| Scene ohne ffmpeg auf dem Rechner | – | angenommen, ohne Vorschau |
| Scene, nach kaputtem Video das nächste | – | geht, gezogen und mit „Choose another video“ |
| Scene, Create | – | Video hochgeladen, Auftrag an ComfyUI geschickt |
| Chat, Bild ziehen | „The dropped file did not reach LU“ | hängt an der Nachricht (X11, Wayland, XWayland) |
| Motion, Video und Foto ziehen | – | beide da (X11) |
| 3D, Video ziehen | – | acht Standbilder (X11) |
| Extend, Clip ziehen | – | „Continues: scene-room.mp4“ (X11, Wayland) |
| Bild neben jede Stelle ziehen | LU ist weg, das Fenster zeigt das Bild | LU bleibt (X11, Wayland) |

Das deb lief nativ unter Wayland. Das AppImage startet immer als X11-Programm, unter Wayland also über XWayland. Es brauchte am virtuellen Bildschirm `LD_PRELOAD` mit der Wayland-Bibliothek des Systems, in v3.1.9 genauso.

**Dabei gefunden und behoben:**
- Unter Linux öffnete das Fenster eine daneben abgelegte Datei und verdrängte LU. `stay_in_lu.rs` verbietet LUs Fenstern jeden Wechsel zu einer Datei, auch während die Seite noch lädt.
- Die große leere Bühne von Extend nahm nichts an. Jetzt nimmt ganz Create die Datei und gibt sie ans passende Feld. Liegt ein Fenster darüber, nimmt das Darunterliegende nichts.

Bilder liegen im Notizordner der Zentrale unter `a217/`.

## Offen

- **Swap auf Linux:** läuft nur über LU Cloud und braucht eine Anmeldung, auf dem Server nicht geprüft. Das Ziehen dort ist im Browsertest belegt.
- Echte Grafikkarte und ein fertiges Video (der Ersatzdienst rechnet nichts). GNOME und KDE selbst liefen nicht, geprüft sind Openbox und Sway.
- Das Video des Melders liegt nicht vor.
- Nicht in der gebauten Mac- oder Windows-App geprüft.
- Die Vorschau spielt ohne Decoder nicht. Scene zeigt dann das erste Bild, Motion ein schwarzes Feld. H.264 im AppImage bringt PR 435.
