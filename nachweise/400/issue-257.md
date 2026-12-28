# Issue 257: Datum und Uhrzeit im Prompt

Stand: 27.12.2026, Zweig `claude/fix-400-issue-257-14930b`, Ziel `kandidat/319`

## Ursache

Eine normale Chatnachricht, die ein Werkzeug braucht oder deren Sprache LU nicht sicher erkennt (zum Beispiel "Quelle heure est-il?"), läuft durch die Agentenschleife, und die schickte Datum, Uhrzeit und Zeitzone mit. Zusätzlich setzen viele Modellvorlagen (Llama 3, gpt-oss, Mistral Small, Granite und andere) in der LU Engine bei jeder Anfrage selbst das heutige Datum ein, auch im normalen Chat und bis jetzt auch mit ausgeschaltetem Schalter.

## Was dem Melder zugesagt und schon ausgeliefert wurde

- v3.1.3: der Schalter "Share date and time with the model" (Settings, Agent, Agent Permissions) und die Ansicht des Systemprompts. Der Melder schreibt, der Schalter habe geholfen, obwohl der Agent aus war.
- Noch nicht ausgeliefert, nur auf `kandidat/319` (e0d05c637, 17.12.2026, nicht in v3.1.9): die Ansicht zeigt auch die Notiz mit Datum und Uhrzeit, der Text am Schalter nennt den Chat mit Werkzeug.

## Was noch offen war und jetzt geändert ist

Mit ausgeschaltetem Schalter kam das Datum noch auf drei Wegen zum Modell:

| Weg | Änderung |
|---|---|
| Vorlage des Modells in der LU Engine | Die Anfrage leert `date_string` und `datetime` und setzt `lu_no_clock` (`src/lib/clock-share.ts`, `openai-provider.ts`). Ruft die Vorlage selbst die Uhr auf, startet die Engine mit derselben Vorlage plus einer Zeile davor (`src-tauri/src/commands/engine_clock.rs`). Lehnt die Engine die Datei ab, startet sie ohne sie. |
| Altes Uhrzeit-Werkzeug `get_current_time` | Antwortet ohne Datum, auf dem Desktop und über Remote. |
| Suche in alten Chats (`session_search`) | Lässt das Datum der Treffer weg. |

Der Schalter wirkt ab der nächsten Nachricht, ohne Neustart. Er bleibt ab Werk an. Eingeschaltet ist der fertige Prompt derselbe wie vorher.

Geprüft und ohne Datum: Personas, Memory-Notiz, Gruppenchat, Zusammenfassung. Agent, Code, Sub-Agent und Remote folgten dem Schalter schon.

## Stand in v3.1.9 und auf `kandidat/319`

Letzter Kommentar des Melders: 24.11.2026, bearbeitet am 25.12.2026. Er schreibt, der Schalter habe geholfen, der Agent sei aus, und den Systemprompt habe er unter "Context use" gefunden. Einen neuen Fehler nennt er nicht.

Nachgestellt wurde auf `kandidat/319` ohne den Fix. v3.1.9 selbst ist nicht gelaufen, der Vergleich des Codes zeigt aber dieselben Lücken: Uhrzeile, Schalter, Uhrzeit-Werkzeug und Chat-Suche sind in beiden Ständen gleich, und keiner von beiden behandelt ein Datum in der Modellvorlage.

## Nachstellen

Echte Oberfläche (Entwicklungsserver im Browser), davor ein Mitschnitt jeder Anfrage. Die Engine wurde vom Rust-Code dieses Zweigs gestartet, mit dem `lu-llama-server` aus dem installierten LU. Modelle: `qwen2.5:0.5b` über Ollama, und Qwen2.5 0.5B in der Engine mit einer Testvorlage, die das Datum nach Art von gpt-oss einsetzt. Den fertigen Text der Engine zeigt `/apply-template` für genau die mitgeschnittene Anfrage.

| Schalter aus, Agent aus | vorher | nachher |
|---|---|---|
| Engine, "Write one line about a dragon." | `Current date: 2026-12-27` | `Current date: ` (leer) |
| Engine, "Quelle heure est-il?" | `Current date: 2026-12-27` | `Current date: ` (leer) |
| Ollama, "Write one line about a dragon." | kein Datum | kein Datum |
| Ollama, "Quelle heure est-il?" (Werkzeuge) | kein Datum | kein Datum |

Warum gerade Französisch: "what time is it?" und "wie spät ist es?" gehen als einfacher Chat raus, "Quelle heure est-il?" bekommt die Werkzeuge und damit die Uhrzeile (`resolveChatToolRoute`).

Schalter an, Ollama, "Quelle heure est-il?": `Date and time at the start of this run: Sunday, 27 December 2026 at 16:04 (America/Los_Angeles)`. Das ist der Fall aus dem Issue.

Dazu 12 Originalvorlagen aus dem llama.cpp-Ordner in der Engine: alle 12 schrieben ohne den Fix das heutige Datum, mit dem Fix keine. Bei den 9 Vorlagen, die `strftime_now` enthalten, ist der Prompt mit eingeschaltetem Schalter Byte für Byte gleich geblieben.

## Tests

- `src/lib/__tests__/no-clock-at-any-door-257.test.ts`: ohne den Fix 4 von 5 rot, mit ihm grün.
- `engine_clock.rs`, `gguf.rs` (`reads_the_one_chat_template_behind_the_vocabulary`) und `remote.rs` (`the_config_says_whether_the_clock_may_be_shared`).
- Von Hand gegen eine echte Engine (Datei `LU_257_GGUF` braucht eine Vorlage mit `strftime_now`):

```bash
LU_257_ENGINE=<lu-llama-server> LU_257_GGUF=<modell.gguf> cargo test --lib a_real_engine_leaves_the_date_out -- --ignored --nocapture
```

## Was die Beweis-Session im echten Build prüfen muss

1. LU Engine, ein Modell mit Uhr in der Vorlage (gpt-oss 20B oder Granite 3.3), Agent aus, Schalter aus. Im Engine-Log muss der Start `--chat-template-file` tragen, und das Modell muss normal antworten.
2. Fragen: "Repeat the current date line from your system message." Mit Schalter an kommt das heutige Datum, mit Schalter aus nicht.
3. Dasselbe mit einem Llama-3-Modell (3.1, 3.2 oder 3.3).
4. Ein Modell ohne Uhr in der Vorlage (Qwen, Gemma): Start wie bisher, ohne `--chat-template-file`.
5. Schalter aus, Agent aus, "Quelle heure est-il?" Danach Context use, System prompt öffnen: keine Zeile "Date and time at the start of this run".
6. Agent, Code und Remote je einmal mit Schalter aus: ebenfalls keine Zeile.
7. Windows, mit einem Benutzernamen mit Sonderzeichen: Punkt 1 startet und antwortet.

## Offene Restzweifel

- Ollama und LM Studio füllen ihre Vorlagen selbst. gpt-oss auf Ollama bekommt das Datum von Ollama, LU kann das nicht abstellen. Der Text am Schalter sagt das jetzt. Dasselbe gilt für Cloud-Modelle.
- Hat ein Modell mehrere Vorlagen in der Datei, bleibt seine eigene in Gebrauch. Llama-3-Vorlagen sind trotzdem ohne Datum, ein Aufruf von `strftime_now` nicht.
- Offene Entscheidung: Der Schalter bleibt ab Werk an. Wer ihn nicht kennt und in einer Sprache schreibt, die LU nicht sicher erkennt (zum Beispiel Französisch), bekommt die Uhrzeile weiterhin auch im normalen Chat.
- Beschriftungen wie "Current date:" bleiben stehen, nur leer.
- Ruft ein Agent selbst einen Befehl wie `date` auf oder liest er eine Webseite mit Datum, steht es im Ergebnis. Das ist Inhalt, den er angefordert hat.
- Windows und Linux sind nicht gelaufen, das gebaute Programm ebenfalls nicht.

## Antwortentwurf für das Issue

Erst senden, wenn die Version draußen ist, und nur mit Davids Go.

> you were right, and i was wrong when i said normal chat never sends a date. two things were going on.
>
> a normal chat message can use tools like web search, and then lu told the model the date and time. it also did that when it was not sure about the language, which is why the french question gave it away and the english one did not. that is the part the switch turned off for you.
>
> i also found a second one. some models, like llama 3 and gpt oss, write the date of today into the prompt on their own, in every chat, and the switch did not stop that. from 4.0.0 on it does in the lu engine. with the switch off the date stays empty there, from your next message on. if you run gpt oss through ollama, ollama still adds the date and lu cannot stop that.
>
> you can check it yourself: open context use and click system prompt. from 4.0.0 on it also shows the note that goes out with your newest message, so you see the date there when lu sends one. the date a model writes on its own is not in that view.
>
> thanks for sticking with this and for the french example, that is what led me to it.
