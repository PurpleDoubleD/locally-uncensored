# A183: Bild auf dem Referenzplatz landet zusätzlich in der Liste

Gemeldet in Discord #bug-reports am 26.12.2026, von einem Moderator nachgestellt.

## Ursache
`ReferenceStrip` hielt das Ablegen nicht an. Es stieg zur Bühne (`FitStage`,
`SourcePreview` in `Stage.tsx`) auf, und die nimmt jede Datei in die Liste
„mehrere Bilder bearbeiten" (`addBatchFiles`). Galeriebilder tragen keine Datei,
der Dateidialog löst kein Ablegen aus, deshalb waren beide nicht betroffen.

## Änderung
`slotDrop.ts`: ein Ablageplatz behält das Ziehen und das Ablegen für sich.
Benutzt von der Referenzleiste, dem Endbild und den Referenzen im Reiter Image.
- Die Referenzleiste war betroffen, auch wenn sie voll war: Dann kam die Datei
  nur in die Liste. Jetzt wird sie nicht angenommen.
- Endbild (Animate) und Image-Referenzen lösten den Fehler heute nicht aus, weil
  es die Liste dort nicht gibt. Sie sind vorsorglich gleich gebaut.
- Die übrigen Ablageplätze (Scene, Character, Training, Chat) liegen in keiner
  Fläche, die Dateien in die Liste legt. Sie sind unverändert.

## Tests
`a-drop-on-a-reference-place-stays-there.test.tsx`, ohne die Änderung 2 von 3 rot
(`['gallery.png', 'person.png']` statt `[]`), mit ihr alle grün. Der dritte Test
hält fest, dass das Hauptbild die Liste weiter füllt.

Ganze Reihe: 29 636 grün, 127 übersprungen, 2 rot (`agent-bench-tasks-check-themselves`
CO9 und CO10, während nebenan der Rust-Bau lief). Allein laufen dort alle 10 grün,
die Änderung berührt die Datei nicht. `tsc -b` und eslint sind sauber.

## Lauf in der gebauten Mac-App
Testbau mit eigener Kennung, einmal ohne und einmal mit der Änderung. Die Datei
kam über die AppKit-Aufrufe der WKWebView (`draggingEntered`, `draggingUpdated`,
`performDragOperation`) mit einer Datei-URL, nicht über nachgebaute JS-Ereignisse.

| Ablage | ohne Änderung | mit Änderung |
|---|---|---|
| Referenzplatz | 1 Referenz, Liste mit 2 Bildern | 1 Referenz, keine Liste |
| Hauptbild | Liste mit 2 Bildern | Liste mit 2 Bildern |
| volle Leiste (9) | nicht gemessen | 9 Referenzen, keine Liste |

Im Testbau vorgegeben: das Galeriebild, der Modelleintrag Qwen-Image 2.1 und die
übersprungene Einrichtungskarte, denn auf der Testkennung ist kein Modell
installiert. Es wurde kein Bild gerechnet.

## Offen
- Windows und Linux nicht in der App geprüft.
- Wer neben die Kacheln ablegt, etwa auf den Hinweistext darunter, trifft weiter
  die Bühne, und das Bild kommt in die Liste.
- Voll belegte Leiste: Der Mac zeigt beim Ziehen trotzdem das Kopieren-Zeichen.
