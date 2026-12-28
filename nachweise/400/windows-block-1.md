# Windows-Block 1 (purple): Zwischenstand

**Unter Windows ist noch nichts geprüft.** Der Block wurde am 28.12.2026 um 04:01 deutscher Zeit nach einer Minute angehalten: Auf dem PC arbeiteten Davids eigene Claude-Agenten und Blender. Dort wurde nur die Lage gelesen, nichts gestartet. Weiter geht es erst nach Davids Antwort.

| Issue | Unter Windows geprüft | Was offen bleibt |
|---|---|---|
| #342, #336, #257, #255, #275, #294, #260, #365 | nein | alles aus [dem Plan](windows-block-1-plan.md) |
| #359, #375 | nein | echter Lauf nicht möglich, an den geprüften Stellen fehlen die Dateien. PR #425 ist nicht im Prüfstand |

## Prüfstand
- `kandidat/319` (60adbc840) plus die Draft-PRs #415 bis #420, zusammengeführt in d8a8c5a5a. Keine Konflikte.
- `tsc -b` grün. `src/lib/__tests__`, `src/stores` und `src/hooks`: 12.867 Tests grün, 1 rot.
- Der rote Test ist ein echter Fund in PR #417: `no-clock-at-any-door-257.test.ts:75` enthielt eine Adresse mit einem Wort, das `silent-repo.test.ts` verbietet. Der erneute Testlauf danach blieb hängen (neu kopierte Programme starten auf dem Mac gerade nicht) und ist beendet, der Test ist also noch nicht wieder grün gesehen. **Hier im Prüfstand geändert, in PR #417 noch nicht.** Dort muss dieselbe Zeile vor dem Merge geändert werden.
- Windows-Testbau mit eigener Kennung `com.purpledoubled.lu-w400`, auf dem Mac gebaut, unter Windows noch nicht gestartet. Er stammt von d8a8c5a5a; der Fix danach betrifft nur einen Test.

## Was am Neustart von purple hängt
Der hängende Testprozess von bau-319 (PID 10764) hält die Einmal-Sperre des installierten LU. Dazu gehören PID 2380, die Aufgabe `lu319b-start` und `C:\lu-319b\start.exe`. Unverändert gelassen.

## An den geprüften Stellen auf purple gefundene Modelle
Nur Juggernaut XL, kein Chatmodell, kein Wan, kein FLUX.3, kein VACE.
