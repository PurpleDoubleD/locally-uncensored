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
- Browsertests in Chromium mit zwei Videos, deren Bild es nicht lesen kann: eines lädt ohne Bild, eines endet im Fehler wie unter Linux. Von 14 neuen Tests liefen 13 auch ohne den Fix, alle 13 rot. Einzeln nachgestellt sind Scene, Animate, Swap, Motion, 3D-Video, Extend, Profilbild und Chat. Die übrigen Stellen der Tabelle tragen dieselbe Marke, ein Test wacht darüber.
- Das Ziehen auch als echter Browser-Vorgang: mit Datei von der Platte, und für Linux mit Adresse ohne Datei.
- WebKit (Playwright, Mac): dieselben Abläufe grün. Zwei Tests passen dort nicht, weil WebKit auf dem Mac das Testvideo nicht abweist.
- Linux-Code: Typprüfung und clippy für x86_64-unknown-linux-gnu, Logik in Rust-Tests.
- Ganze Reihen: 29.656 Modultests und 4.153 Rust-Tests grün, 895 Browsertests grün. 4 Browsertests sind rot (`memory-import-dedupe`, `memory-import-history`, zweimal `remote-memory`), ohne diese Änderung genauso.

## Offen

- **Nicht auf Linux gelaufen.** Nicht belegt ist, dass GTK die Dateien in der gebauten App so meldet wie erwartet, unter X11 und Wayland, im AppImage und im deb.
- Das Video des Melders liegt nicht vor, der Codec ist ein Schluss.
- Nicht in der gebauten Mac- oder Windows-App geprüft.
- Die Vorschau spielt ohne Decoder nicht, sie zeigt dann das erste Bild. H.264 im AppImage bringt PR 435.
