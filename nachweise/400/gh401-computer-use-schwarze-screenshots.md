# GH #401: Computer Use nimmt nur schwarze Bilder auf

Stand: 30.12.2026, Zweig `fix-400-cu-black-screenshot-401`, Basis `kandidat/319` (`3b671c504`).
Nichts davon lief bisher auf einem echten Windows.

## Ursache

Sehr wahrscheinlich war nicht die Aufnahme schwarz. LU hat das fertige Bild selbst geschwärzt.

1. LU schwärzt jedes Fenster, das für das Modell gesperrt ist. Dazu gehörte jedes Fenster, das Windows „elevated“ nennt (mit Administratorrechten).
2. Der Melder arbeitet unter `C:\Users\Administrator` (66 Pfade in seinem Log). Für das eingebaute Administrator-Konto dokumentiert Microsoft als Vorgabe, dass alle Programme mit vollen Rechten laufen („Admin Approval Mode for the built-in Administrator account“: Disabled).
3. Dort ist also jedes Fenster „elevated“, auch der Desktop selbst (`explorer.exe`), und der füllt den ganzen Bildschirm. Folge: ein ganz schwarzes Bild.

Das erklärt jede Beobachtung im Issue:

| Beobachtung | Erklärung |
|---|---|
| schwarz bei Chrome und beim Explorer, mit einem und mit zwei Monitoren | jedes Fenster und der Desktop sind gesperrt |
| kein Fehler im Log | die Aufnahme gelang, das Schwärzen ist Absicht |
| PowerShell und Snipping Tool zeigen ein normales Bild | sie schwärzen nichts |

Es hängt demnach am Konto, nicht an Windows 10. Mit abgeschalteter Benutzerkontensteuerung passiert dasselbe, auch unter Windows 11.

Nicht bewiesen: Der Ordnername belegt das eingebaute Konto nicht völlig sicher. Deshalb ist auch der andere denkbare Fall abgedeckt, dass Windows wirklich ein schwarzes Bild liefert.

## Was sich ändert

**Rechte (`desk/rights.rs`).** „Elevated“ sperrt ein Fenster nur noch, wenn es mehr Rechte hat als LU. Freigegeben wird allein, wenn alle drei Punkte zutreffen: LU ist elevated, der Desktop ist es auch, und das Fenster steht nicht über LU.
- Auf einem gewöhnlichen Konto ändert sich nichts, auch nicht, wenn LU „als Administrator“ gestartet wurde.
- Terminals, Passwortmanager, Systemeinstellungen und Systemdialoge bleiben überall gesperrt.

**Aufnahme.** Der bisherige Weg (GDI, über `xcap`) bleibt der erste. Er geht auf Windows 10 und 11.
1. Schlägt er fehl oder ist das Bild ganz schwarz, nimmt LU den zweiten Weg: Desktop Duplication (`platform/duplication.rs`, ab Windows 8, ohne Rahmen, auch mit zwei Grafikkarten und gedrehtem Bildschirm).
2. Bleibt es schwarz, blendet LU sein Leuchten am Rand aus, hört auf, sein Panel aus Aufnahmen herauszuhalten, und schaut noch einmal. Hilft das nicht, kommt beides zurück.
3. Bleibt es schwarz, bekommt das Modell kein Bild, sondern den Grund. Im Chat steht „No picture: the system handed LU a black screen.“

**Alles gesperrt.** Ist wirklich alles Sichtbare gesperrt, geht kein schwarzes Bild mehr ans Modell. Es bekommt den Grund und die Fensterliste.

**Log.** Jeder dieser Fälle schreibt eine Zeile mit `[computer]`.

Keine neue Abhängigkeit: nur weitere Teile des schon benutzten Pakets `windows` 0.61, `Cargo.lock` unverändert.

## Geprüft auf dem Mac

- Rust: `cargo test --lib` 4154 grün. Neu: Rechte-Regel, Schwarzbild-Erkennung, Wahl des Wegs, zweiter Blick, gedrehter Bildschirm, der nachgestellte Fall des Melders.
- Windows-Code: ganze Kiste mit `cargo clippy --target x86_64-pc-windows-msvc -D warnings` geprüft, mit Tests. Das prüft Typen, es führt nichts aus.
- TypeScript: 29.638 grün, 127 übersprungen. `tsc -b` und eslint sauber.

## Nur auf einem echten Windows 10 (19045) prüfbar

1. **Hauptfall:** am eingebauten Konto `Administrator` anmelden, Computer Use starten. Mit 3.1.9 muss das Bild schwarz sein, mit diesem Stand normal. Das beweist zugleich die Ursache.
2. **Beide Wege:** `cargo test --lib both_ways_show_every_display -- --ignored --nocapture`. Zeigt die Rechte von LU, Desktop und Fenstern und prüft beide Wege auf jedem Bildschirm.
3. **Gegenprobe:** gewöhnliches Konto. Das Bild ist normal, ein als Administrator gestartetes Programm bleibt schwarz und gesperrt, auch wenn LU selbst als Administrator läuft.
4. **Administrator-Konto:** ein Terminal und die Registrierung bleiben schwarz und gesperrt.
5. **Leuchten und Panel:** beide sind nicht im Bild und machen es nicht schwarz.
6. **Bildschirme:** zwei Monitore, Skalierung 125 oder 150 %, ein gedrehter Monitor, HDR an.
