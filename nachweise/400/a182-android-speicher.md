# A182: Android lädt ein 4B-Modell nicht, „Not enough memory"

Gemeldet in Discord am 26.12.2026: Galaxy S25 Ultra, 12 GB, „3.1.5 or earlier",
Huihui-Qwen3.5-4B Q4_K_M, „needs about 3448 MB and this device has 2647 MB available".

## Befund
- Die Zahl stimmt: Die Datei im Katalog hat 2 707 514 688 Bytes, mal 1,2 plus
  350 MB sind 3448 MB. Es ist das Modell, das LU für 12-GB-Handys selbst vorschlägt.
- Verlangt war, dass der ganze Bedarf schon frei ist. „MemAvailable" zählt aber
  nicht mit, was Apps im Hintergrund halten. Android beendet sie, wenn die App im
  Vordergrund Platz braucht. Die Grenze passt für iOS, für Android ist sie zu streng.
- Die Reihenfolge war schon richtig: erst entladen, dann messen, dann laden (seit
  3.0.8). Ein Test hält sie jetzt fest.
- Seit 3.1.5 hat sich an der Prüfung nichts geändert, 3.1.9 verhält sich gleich.
- Dieselbe strenge Grenze stand im Vorausladen des Chats (`preloadFit`).

## Änderung
Auf Android lädt ein Modell, wenn der Bedarf frei ist (wie bisher) oder wenn beides gilt:
1. Der Bedarf liegt höchstens bei 40 % des eingebauten Speichers.
2. Mindestens die Hälfte des Bedarfs ist schon frei. Das deckt, was Android nicht
   zurückholen kann (KV-Cache, Puffer). Der Rest sind Seiten der eingeblendeten
   Modelldatei, die nachrücken, wenn der Hintergrund weicht.

iOS bleibt streng, dort ist die Zahl die harte Grenze der App. Ein 8-GB-Handy
bekommt das 4B-Modell weiter nur, wenn genug frei ist. Das Vorausladen folgt
derselben Regel, ein Test hält die Zahlen in Rust und TypeScript gleich.

Neuer Text: „Not enough memory for this model: it needs about 3.4 GB, and 1.5 GB of
this device's 11.7 GB are free. Close other apps and try again, or choose a smaller
model." Die Engine-Meldung auf dem Handy zeigt ihn jetzt ganz, vorher stand dort nur
„Not enough free memory to load … right now."

Die 40 und 50 Prozent sind gerechnet, nicht an einem Handy gemessen.

## Tests
- Rust: mit der alten Regel wird der Test mit den Zahlen der Meldung rot, mit der
  neuen grün. Ganze Reihe 4143 grün, clippy sauber.
- TypeScript: Vorausladen ohne die Änderung rot („no-room"), mit ihr grün.
  Handy-Tests 3327 grün, `tsc -b` und eslint sauber.
- Ganze TypeScript-Reihe: 29 654 grün, 1 rot (`keine-klasse-aus-prosa`,
  `bg-blue-500/20`). Der Test läuft nur, wenn ein `dist` da ist. Die Klasse steht
  nicht in den geänderten Dateien.
- `cargo clippy --features inproc-engine` meldet auf dem Mac `attach_blocking` in
  `engine_token.rs` als unbenutzt, auch das nicht aus dieser Änderung.

## Lauf im Android-Emulator (Android 14, 12 GB, echte App als Debug-Bau)
Speicher mit einem kleinen Hilfsprogramm belegt, Modelldatei als leere Attrappe in
echter Größe, Start über das echte Kommando `start_bundled_engine`.

| Bau | frei | Antwort |
|---|---|---|
| vorher | 2640 MB | „needs about 3448 MB and this device has 2641 MB available" |
| nachher | 2633 MB | Speicherprüfung bestanden, danach „could not be loaded" wegen der Attrappe |
| nachher | 1516 MB | abgelehnt, mit dem neuen Text |

## Was nur ein echtes Gerät zeigt
- Ob das 4B-Modell auf dem S25 Ultra bei rund 2,6 GB freiem Speicher wirklich lädt
  und antwortet, ohne dass Android LU beendet, und wie schnell es dann ist.
- Ob Samsungs Speicherverwaltung den Hintergrund rechtzeitig räumt.
- Der Schutz danach ist auf neuen Geräten schwächer: Ab Android 14 bekommen Apps die
  Stufe „RUNNING_CRITICAL" nicht mehr, auf die LU das Modell entlädt. Es bleibt die
  Abfrage alle 5 Sekunden, und die gibt nur das Dokumentmodell frei.
- Der neue Text wurde nicht auf einem Bildschirm angesehen.
