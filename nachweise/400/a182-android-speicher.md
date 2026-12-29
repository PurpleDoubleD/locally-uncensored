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

Die 40 und 50 Prozent sind gerechnet und im Emulator geprüft, nicht an einem Handy.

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

## Schutz bei knappem Speicher (Nachtrag)
Solange ein Chatmodell geladen ist, sieht LU auf Android jede Sekunde selbst nach.
„Verfügbar" zählt die Seiten der Modelldatei mit. Liegt das ganze Modell im Speicher,
ist der Wert also mindestens so groß wie die Datei.

| Stufe | Grenze | was LU tut |
|---|---|---|
| knapp | halbe Modellgröße, mindestens 5 % des Speichers und 300 MB, 3 Messungen in Folge | entlädt, sobald seit 5 s keine Antwort läuft |
| kritisch | ein Viertel der Modellgröße, mindestens 3 % und 200 MB, 2 Messungen in Folge | entlädt sofort, eine laufende Antwort endet mit einem Satz |

Der Text der Antwort bleibt stehen. Darunter: „The answer stops here because this device
ran short of memory. The model was unloaded and loads again with your next message."
Keine neue Einstellung, iOS unverändert.

**Dabei gefunden und behoben:** Android meldet Speichermangel (`onLowMemory`) zum Teil
erst eine Minute später. Im Emulator hat das ein frisch geladenes Modell mitten in der
Antwort entladen, bei rund 10 GB frei. LU glaubt der Meldung jetzt nur, wenn das Modell
in dem Moment nicht in den verfügbaren Speicher passt oder der Speicher knapp ist.

### Lauf im Emulator mit geladenem Modell
Android 14, 12 GB. Das Testmodell ist selbst erzeugt (2,5 GB, Zufallsgewichte), es lädt
und schreibt wirklich, nur ohne Sinn. Der Speicher wurde mit einem Hilfsprogramm belegt,
das Android nicht beenden kann, im zweiten Block dazu mit einer Hilfs-App aus vielen
Hintergrund-Prozessen.

| Lage | Ergebnis |
|---|---|
| 2,6 GB verfügbar, nichts weicht | 112 Textteile in 15 s, volles Tempo |
| 2,2 GB verfügbar, nichts weicht | 2 Textteile in 15 s: das Modell passt nicht mehr ganz hinein |
| 1,8 GB frei vor dem Start, Hintergrund-Apps offen | Android beendet 17 Prozesse, danach 2,7 GB verfügbar, volles Tempo, LU bleibt offen |
| Antwort läuft, knapp (rund 0,8 GB) | LU wartet |
| Antwort läuft, kritisch (509 MB) | nach 5 s entladen, Text und Hinweis stehen im Chat |
| Senden, solange knapp | abgelehnt mit Bedarf, frei und gesamt |
| Senden, sobald Platz ist | Modell lädt wieder und antwortet, die verspäteten Warnungen werden übergangen |
| keine Antwort läuft, knapp (978 MB) | entladen, Hinweis mit „Load now" |

LU lief in allen Läufen weiter, Android hat es nie beendet.

### Tests
Schwellen, Ablauf (knapp, warten, entladen, neu zählen), Ruhezeit nach einer Antwort,
Satz am Ende einer abgebrochenen Antwort, verspätete Warnung. Hinweis und erneutes Laden
in `engine-view.test.ts`. Rust 4144 grün, TypeScript 29 640 grün, clippy, `tsc -b` und
eslint sauber, Android und iOS typgeprüft.

## Was nur ein echtes Gerät zeigt
- Ob das 4B-Modell auf dem S25 Ultra bei rund 2,6 GB freiem Speicher lädt und flüssig
  antwortet. Das hängt daran, wie viel Samsung im Hintergrund räumt.
- Ob die Grenzen auf dem Gerät früh genug greifen, bevor Android LU beendet, und ob sie
  im Alltag nicht zu früh greifen.
- Wie langsam ein Modell wird, das nicht ganz in den Speicher passt. Das hängt am
  Flash-Speicher des Geräts.
- Während das Modell noch lädt, kann LU nicht abbrechen. Reicht es dann nicht, entlädt
  LU es direkt danach.
