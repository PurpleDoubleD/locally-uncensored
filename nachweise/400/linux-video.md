# Linux-Video: Issues 286, 394 und 413

**Ergebnis: alle drei behoben und am 28.12.2026 auf echtem Linux nachgewiesen, vorher und nachher.** Geprüft auf Ubuntu 24.04 und Arch Linux. CachyOS selbst hatten wir nicht, es baut auf Arch auf.

**Entscheidung für David:** Das AppImage bringt jetzt einen H.264-Decoder mit. Es wächst von 134,3 auf 179,9 MB, und H.264 ist in manchen Ländern patentiert (Abschnitt „Lizenz“).

## Ursache
Das AppImage bringt sein eigenes GStreamer mit und nutzt nur dieses. Es bekommt die Plugins, die auf der Baumaschine liegen, und dort fehlte alles für H.264. Die Codecs auf dem System des Nutzers helfen deshalb nicht.

| Issue | Was der Nutzer sah | Ursache |
|---|---|---|
| 286 | Extend: „Could not read the clip: could not read the video“ | Das Fenster kann das MP4 nicht lesen |
| 394, 413 | Schwarze Kachel, „No longer in the ComfyUI output folder“ | Das Fenster kann das MP4 nicht abspielen. LU hielt das für eine gelöschte Datei |

**Dazu gefunden:** Das deb hat denselben Fehler. Ubuntu installiert mit WebKitGTK keinen H.264-Decoder, es schlägt ihn nur vor.

## Was geändert wurde
- `scripts/appimage-video-plugins.sh` (neu) und `.github/workflows/release.yml`: Vor dem Bau kommen drei GStreamer-Teile auf die Baumaschine, nach dem Bau prüft ein Schritt, dass sie im AppImage liegen. Fehlen sie, schlägt der Lauf fehl.
- `src-tauri/tauri.conf.json`: Das deb empfiehlt `gstreamer1.0-libav` und `gstreamer1.0-plugins-bad`. `apt` installiert sie im Normalfall mit.
- Unser PR 395 ist enthalten (Merge): Die Kachel sagt „gone“ nur noch, wenn die Datei wirklich fehlt.
- `src/lib/clip-last-frame.ts`: nur ein Kommentar.

Der Ersatzweg über ffmpeg für Extend, 3D, Swap und Scene war schon im Kandidaten und bleibt für Systeme ohne Decoder.

Der fremde PR 374 hatte denselben Gedanken. Sein Code wurde nicht übernommen und nicht ausgeführt. Unterschied: Er installiert das ganze Paket „plugins-bad“, hier kommen nur zwei Dateien daraus mit.

## Nachstellen
Ein Mietserver, virtueller Bildschirm, keine Grafikkarte. Ein kleiner Ersatzdienst spielte ComfyUI und lieferte fertige Testvideos (H.264 mit AAC, HEVC, VP9). Es wurde also **kein Video erzeugt**, nur angezeigt.
- Vorher: AppImage und deb v3.1.9 aus dem GitHub-Release, Prüfsummen stimmen.
- Nachher: AppImage und deb aus dem Trockenlauf des Release-Workflows, Commit `953987e7c`, [Lauf 52214268433](https://github.com/PurpleDoubleD/locally-uncensored/actions/runs/52214268433).

| Prüfung | v3.1.9 | dieser Zweig |
|---|---|---|
| Arch, Galerie, H.264 und HEVC | schwarz, „no longer in the ComfyUI output folder“ | Bild in der Kachel |
| Arch, Großansicht, H.264 | – | spielt |
| Ubuntu, Galerie, H.264 | schwarz, dieselbe Meldung | Bild, spielt in der Großansicht |
| Extend, H.264 hochladen | „Could not read the clip: could not read the video“ (Ubuntu) | „Continues: LU_h264.mp4“ (Arch) |
| Terminal: „WebKit wasn't able to find a WebVTT encoder“ | ja, wie beim Melder | nein |
| Falscher Hinweis „Your ComfyUI blocks direct loads“ | ja | nein |
| deb auf Ubuntu, H.264 | schwarz | siehe unten |

Auf Arch war ein vollständiges ffmpeg installiert, wie der Melder von 413 es beschreibt. Das half v3.1.9 nicht.

**deb:** Das veröffentlichte deb spielt H.264, sobald die zwei Pakete da sind. Beim neuen deb zeigt der Probelauf von `apt`, dass es sie mitinstalliert. Das neue deb selbst wurde nicht gestartet.

**Ohne Decoder** (neues AppImage, Decoder von Hand entfernt): Die Kachel sagt jetzt „In the ComfyUI output folder, but this window cannot play it“, und Extend liest das Video über ffmpeg.

Bilder liegen im Notizordner der Zentrale unter `linux-video/`, nicht im Repo.

## Größe
| | v3.1.9 | dieser Zweig |
|---|---|---|
| AppImage | 134,3 MB | 179,9 MB |
| entpackt | 447 MB | 551 MB |
| deb | 62,6 MB | 62,7 MB |

Der Zuwachs kommt fast ganz von FFmpeg und dem, was Ubuntus FFmpeg verlangt (65 Bibliotheken).

## Lizenz (nur Darstellung, die Entscheidung liegt bei David)
**Was mitkommt, aus Ubuntu 22.04:** `gstreamer1.0-libav` 1.20.3, FFmpeg 4.4.2 (`libavcodec58` und Verwandte), zwei Dateien aus `gstreamer1.0-plugins-bad` 1.20.3 (H.264/H.265-Parser, WebVTT) und weitere Bibliotheken wie x264 und x265.

- **Urheberrecht:** Ubuntus FFmpeg steht als Ganzes unter GPL v2 oder neuer, x264 und x265 ebenso, vieles andere unter LGPL, BSD oder MIT. LU steht unter AGPL v3, das verträgt sich nach meinem Verständnis. Wer GPL-Programme weitergibt, muss den Quelltext zugänglich machen. In `third-party/` stehen Hinweise zu anderen Teilen, zu den Bibliotheken im AppImage bisher nicht. Das wäre zu ergänzen, wenn David den Decoder will.
- **Patente:** H.264 und H.265 sind in manchen Ländern patentiert. Eine GPL-Lizenz deckt das nicht ab. Ob LU beim Weitergeben eine Gebühr schuldet, kann ich nicht beurteilen.
- **Alternativen:**
  - Decoder weglassen. Dann bleibt die Galerie im AppImage schwarz, nur mit ehrlicher Meldung.
  - OpenH264 von Cisco. Deutlich kleiner und unter BSD, aber ohne HEVC. Cisco übernimmt die Patentgebühr nur für die von Cisco selbst verteilte Datei. Nicht ausprobiert.

Die Versionen sind nicht festgenagelt. Sie kommen signiert aus Ubuntus Paketquelle, wie WebKitGTK auch. Feste Versionen würden brechen, sobald Ubuntu ein Sicherheitsupdate einspielt.

## Tests
- `src/lib/__tests__/the-appimage-plays-mp4-clips.test.ts` (neu): ohne Fix 7 von 7 rot, mit Fix 7 von 7 grün.
- Aus PR 395: `a173-clip-not-gone`, `a173-unplayable-clip-shows-its-folder`, `galleryUrl`, `gallery-wording-per-host`.
- `tsc -b` und eslint auf den geänderten Dateien sauber.
- Ganze Testreihe ohne 26 Dateien, die Skripte oder Programme starten: 29131 Tests grün.
- Diese 26 Dateien einzeln auf dem Mac (dort hängt gerade die macOS-Programmprüfung):
  - 19 Dateien grün.
  - 7 Dateien nicht ganz durchgelaufen: `build-llama-script`, `gh185-linux-arm64-overlay`, `signing-lanes`, `mobile-release-skripte`, `ios-berechtigungstexte-je-preset`, `ios-nur-iphone` (hängen), `test-login-script` (3 von 4 rot durch Zeitüberschreitung). Aus den ersten drei liefen die Tests, die nur Dateien lesen, darunter die zu `release.yml`: 25 grün.
  - Diese 7 bitte auf einem gesunden Rechner oder in der CI nachholen. Die CI läuft bei PRs gegen den Kandidaten nicht von selbst.
- Die Rust-Testreihe lief nicht, am Rust-Code ist nichts geändert.
- Trockenlauf des Release-Workflows: Linux grün, mit beiden neuen Schritten.

## Was die Beweis-Session prüfen muss
1. Release-AppImage auf einem echten Linux-Rechner mit Grafikkarte, am besten CachyOS oder Arch: ein Video **erzeugen** und in Galerie und Großansicht abspielen, auch mit Ton.
2. Extend: ein eigenes MP4 hochladen.
3. deb auf frischem Ubuntu mit `apt install ./datei.deb` installieren und ein Video abspielen.
4. rpm auf Fedora. Dort ist **nichts geändert und nichts geprüft**. Fehlt der Decoder, greifen die neue Meldung und der ffmpeg-Weg.

## Offene Restzweifel
- CachyOS, echte Grafikkarte und echter Bildschirm sind nicht geprüft, Ton auch nicht (der Server hat keine Soundkarte).
- Auf Arch startete das Fenster in beiden Versionen nur mit `LD_PRELOAD=/usr/lib/libwayland-client.so.0`, dem Tipp, den LU selbst ausgibt. Das kann am virtuellen Bildschirm liegen. Die Melder konnten LU starten.
- 286: Paketart und Version des Melders sind unbekannt. Nachgestellt wurde sein Fehlertext mit dem AppImage. Das Anhängen eines Videos im Chat, das er auch erwähnt, wurde nur im Code gelesen: Dort wird die Datei nicht abgespielt.
- 394: Paketart und Version des Melders sind unbekannt.

## Diskussion 421 (Windows, „The video has no picture yet“)
**Andere Ursache, gleiche Codestelle.** Unter Windows gibt es kein GStreamer. Die Meldung kommt aus `grabFrame` in `src/lib/video-frames.ts`, wenn das Fenster das Video lädt, aber keine Bildgröße bekommt. „Ton ja, Bild nein“ passt zu einem Format, das Windows nicht dekodiert, etwa HEVC vom Handy. Das ist eine Vermutung, das Format ist nicht bekannt.

In v3.1.9 endet der 3D-Tab dort. Im Kandidaten liest LU die Bilder dann mit ffmpeg, falls es eins findet (`src/lib/clip-frames.ts`). Das dürfte helfen, ist unter Windows aber nicht geprüft. Hier wurde nichts dafür geändert.

## Antwortentwürfe (nicht gesendet)
**286**
> hey, i found it. the linux app was missing the part it needs to read most mp4 files, that is why you only got that short error. in 4.0.0 it is included, and picking a clip in extend works in my test on arch. if you still see the message then, tell me which kind of video file it is and whether you use the appimage, the deb or the rpm.

**394**
> hey, your videos were never deleted. the window could not play them and then wrongly said the file is gone. both is fixed in 4.0.0, the videos play in the gallery and the message only shows up when a file is really missing. until then you find them in the comfyui output folder.

**413**
> hey, short update. i could reproduce exactly what you saw, also on arch with all codecs installed. the appimage only uses its own video parts and the one for this format was missing. in 4.0.0 it is included and the videos play in the gallery and in the large view. the download gets about 45 mb bigger because of that.
