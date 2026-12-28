# Issue 261: Stable Fast 3D wird nach fünf Minuten Stille beendet (macOS)

**Ergebnis: Der Abbruch ist seit v3.1.3 behoben, gemessen am 27.12.2026 in einer echten Mac-App mit TripoSR. Ein echter Lauf mit Stable Fast 3D (SF3D) selbst fehlt weiter.** Seine Gewichte sind bei Hugging Face gesperrt, bis David die Lizenz annimmt. Kein neuer Programmcode in diesem Zweig.

## Ursache
Die App beendet einen 3D-Lauf, von dem sie fünf Minuten nichts hört. Die Läufer meldeten sich nur an Schrittgrenzen. Ein Schritt, der länger rechnet, sah deshalb wie ein Hänger aus.

## Was es behebt (schon veröffentlicht, v3.1.3)
Commit `a9b706776`: Beide Läufer (`run_sf3d.py`, `run_triposr.py`) sagen alle 30 Sekunden, in welchem Schritt sie sind. Der Herzschlag-Code ist in beiden Dateien wortgleich. Der Wächter in `mesh3d.rs` ist für beide Modelle derselbe. Endet ein Lauf trotzdem, nennt die Meldung den Schritt.

## Warum kein echter SF3D-Lauf
- `stabilityai/stable-fast-3d` ist gesperrt („gated“). Nötig sind die Zustimmung zur Stability AI Community License und ein Hugging-Face-Token.
- In der Test-App ohne Token lehnt LU die Einrichtung ab und sagt, was zu tun ist.
- Laut Notizen vom November gab es damals auch mit Davids Token „403“, weil die Zustimmung fehlte. Ob sie inzwischen da ist, wurde nicht geprüft und kein Token benutzt.

## Nachstellen
Test-App vom Stand `60adbc840`, eigene Kennung, eigener Datenordner, Fenster unsichtbar. TripoSR (MIT, nicht gesperrt) wurde über den Weg der App geladen, von Hugging Face und GitHub, geprüft gegen die festen Prüfsummen. Eingabe: ein selbst erzeugtes Bild einer Tasse. Gestartet über Create, 3D, From image, Standard.

TripoSR ist auf diesem Mac nach 50 s fertig. Für einen langen stillen Schritt wurde der Läufer **nur in der Test-App** geändert: Er rechnet im Schritt „shape“ das echte Modell 390 s lang immer wieder und meldet dabei nichts. Der Wächter blieb unverändert bei fünf Minuten.

| Lauf | Ergebnis |
|---|---|
| normal | fertig nach 50 s, 184.352 Dreiecke |
| 390 s stiller Schritt, **mit** Herzschlag | läuft über fünf Minuten hinaus, **fertig nach 413 s**, 184.352 Dreiecke |
| derselbe Schritt, Herzschlag **aus** (wie vor v3.1.3) | **beendet nach 305 s** |
| echter Hänger (Prozess angehalten) | beendet nach 303 s, Meldung nennt den Schritt |

Log des Laufs mit Herzschlag (gekürzt):
```
01:56:28 [mesh3d] TripoSR at 107cefd: grid 256, cutout true
01:56:58 [mesh3d] still working: shape for 13 s at attention.py:__call__:629
01:57:28 [mesh3d] still working: shape for 43 s at system.py:forward:99
   … alle 30 s eine Zeile …
02:01:28 [mesh3d] still working: shape for 283 s at system.py:forward:99
02:01:58 [mesh3d] still working: shape for 313 s at system.py:forward:99
02:02:58 [mesh3d] still working: shape for 373 s at attention.py:__call__:629
```
Ohne Herzschlag:
```
02:03:29 [mesh3d] TripoSR at 107cefd: grid 256, cutout true
02:08:34 ERROR [mesh3d] The 3D engine stopped answering while building the shape and was ended after five minutes of silence.
```

### Zusatzprüfung für SF3D
Der Herzschlag spricht aus einem Nebenfaden. Ein C++-Schritt, der Python festhält, könnte ihn stumm machen. SF3D bringt zwei solche Teile mit, `uv_unwrapper` und `texture_baker`. Beide liefen mit dem Herzschlag aus `run_sf3d.py` an einer Kugel mit 327.680 Dreiecken:

| Schritt | Dauer | längste Stille bei einem Herzschlag alle 0,05 s |
|---|---|---|
| `uv_unwrapper` | 3,05 s | 0,15 s |
| `texture_baker` auf der CPU | 1,23 s | 0,06 s |
| `texture_baker` auf dem Grafikchip | 0,39 s | 0,05 s |

Sie blockieren den Herzschlag also nicht.

Bilder und das ganze Log liegen im Notizordner der Zentrale unter `issue-261/`, nicht im Repo.

## Tests (schon vorhanden)
- `cargo test --lib mesh3d`: 36 von 36 grün, darunter `the_heartbeat_keeps_a_long_quiet_step_alive_for_both_runners` (mit Herzschlag am Leben, ohne beendet)
- `test_run_sf3d.py` und `test_run_triposr.py`: je 9 von 9 grün, mit dem Python der 3D-Engine

Ein weiterer Test war nicht nötig. Die übrigen Testreihen liefen nicht, weil sich kein Programmcode ändert.

## Was die Beweis-Session prüfen muss
Vorher muss David auf https://huggingface.co/stabilityai/stable-fast-3d zustimmen und in LU ein Lese-Token eintragen (Settings, AI Backends).
1. Create, 3D, Stable Fast 3D einrichten (rund 4 GB Gewichte plus Engine).
2. Ein Bild mit einem klaren Objekt, einmal mit Draft, einmal mit Fine. Beide Male muss ein fertiges Modell herauskommen.
3. Im Log auf `still working` achten: Welcher Schritt dauert wie lange, und wechselt die Stelle?

## Offene Restzweifel
- **Ob SF3D auf einem Mac überhaupt fertig wird, ist nicht belegt.** Beim Melder könnte auch ein echter Hänger vorliegen. Rechnet nur ein Aufruf endlos, hält der Herzschlag den Lauf am Leben, bis die Grenze von 30 Minuten greift. Dann nennt die Meldung Schritt und Stelle.
- Der lange Schritt ist künstlich verlängert, auch wenn das echte Modell rechnet.
- Der alte Stand wurde durch Abschalten des Herzschlags nachgestellt, nicht mit einer App von v3.1.2.
- Debug-Build, nicht das signierte Paket.

Deshalb steht im PR „Refs #261“ und nicht „Fixes #261“: Das Issue meldet SF3D, und dafür fehlt der echte Lauf.

## Antwortentwurf für das Issue (nicht gesendet)
> hey, quick update from me. since 3.1.3 a long quiet step is no longer ended after five minutes. i tested that on my mac with the other 3d model, triposr. i made one step work silently for more than six minutes and it still finished with a model, and without the change the same run was ended at five minutes. what i still have not done is a full run with stable fast 3d itself. could you try it once more on the current version? if it does not finish, the error now names the step it was in, and that would help me a lot.
