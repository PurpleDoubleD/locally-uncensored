# Issue #294: Websuche im Chat (LU Engine, Tavily)

Stand 27.12.2026, Zweig `claude/fix-400-issue-294-5c1dd5`, Basis `kandidat/319`.

## Ergebnis

| Punkt | Ergebnis |
|---|---|
| 1. Der Chat sucht bei einer Faktenfrage von selbst | Auf v3.1.9 nachgestellt. Die Suche kam schon mit `cc6ec763b`, hier ergänzt: Das Modell hält sich jetzt an das Suchergebnis. |
| 2. Gesucht wird über den gewählten Anbieter | Der gewählte Anbieter wurde auch auf v3.1.9 zuerst gefragt. Behoben sind das stille Ausweichen und ein Weg an der Suche vorbei. Der Lauf mit echtem Schlüssel steht aus. |

## Ursachen

**Punkt 1.** Der Chat erkannte „When did Dolly Parton die“ nicht als Frage, die sich mit der Zeit ändert, und bot dem Modell keine Suche an. Auch mit Suche antwortete ein 9B-Modell in einem Lauf aus dem Gedächtnis („alive“), obwohl das Ergebnis vorlag.

**Punkt 2.** Scheitert Tavily (zum Beispiel am Schlüssel), antwortet eine freie Stufe, und die Oberfläche sagte das nie; bei „Auto“ mit eigenem Schlüssel erfuhr es nicht einmal das Modell. Außerdem galt „search the web:“ als erledigt, sobald das Modell irgendein Werkzeug benutzt hatte, etwa nur eine Seite geöffnet: richtige Antwort, kein Abruf beim Suchdienst.

Welcher dieser Wege beim Melder vorlag, ist **nicht bewiesen**. Beide ergeben genau sein Bild.

## Was geändert wurde

- Unter jeder Suche steht, wer geantwortet hat: „Searched with Tavily.“ oder „Searched with Exa. Tavily did not answer: HTTP 401 (check the API key).“ Auch bei zusammengefassten Schritten.
- Bei „Auto“ wird ein Dienst mit eigenem Schlüssel genauso gemeldet wie ein ausgewählter (`search_tiers.rs`, neues Feld `providerAsked`).
- „search the web:“ ist erst mit einer echten Suche erledigt. Bei einer Faktenfrage zählt eine nur geöffnete Seite ebenfalls nicht (`explicit-search.ts`, `useAgentChat.ts`).
- Das Modell liest bei jedem Suchergebnis: neuer als dein Training, bei Widerspruch gilt das Ergebnis.
- Der Tavily-Schlüssel geht nur noch im Kopf der Anfrage mit, wie Tavily es dokumentiert. Vorher stand er zusätzlich im Inhalt. Dass das je gestört hat, ist nicht belegt.

## Echter Lauf auf dem Mac

Zwei Test-Apps mit eigenem Profil, LU Engine, Qwen3.5 9B Heretic Q4_K_M (gleiche Familie wie beim Melder, andere Datei), Agent aus, Eingabe über das normale Textfeld. Alle Suchadressen zeigten auf einen lokalen Mitschnitt-Server mit festem Treffer und ausgedachtem Schlüssel; es ging keine Suche an echte Dienste.

| Lauf | v3.1.9 | Mit Fix |
|---|---|---|
| „When did Dolly Parton die“, Tavily gewählt | keine Suche, „still alive as of 2026“ | 5 von 5: nur Tavily gefragt, 25.08.2026 genannt |
| „Search the web: When did Dolly Parton die“, Tavily gewählt | nur Tavily gefragt | nur Tavily gefragt, Zeile „Searched with Tavily.“ |
| dasselbe, Auto, Tavily lehnt den Schlüssel ab (401) | Exa antwortet, kein Hinweis | Exa antwortet, Zeile nennt Tavily und den Grund |

Zwischenstand mit Suche, aber ohne den Satz „neuer als dein Training“: von zwei ausgewerteten Läufen einer falsch („alive“, bei einem als Test beschrifteten Treffer), einer richtig, aber als unbestätigt bezeichnet. Die fünf Läufe mit Fix hatten einen realistischeren Treffer; wie viel davon der Satz bewirkt, ist deshalb nicht getrennt gemessen.

Die Zeile bei **zusammengefassten** Schritten kam nach diesen Läufen dazu und ist nur im Test geprüft, nicht im gebauten Programm.

## Tests

Ohne den Fix rot, mit ihm grün:

- `src/hooks/__tests__/an-ordered-search-is-run.test.ts`: eine selbst geöffnete Seite ist nicht die Suche (Auftrag und Faktenfrage)
- `src/lib/__tests__/explicit-search.test.ts`: dieselbe Regel einzeln
- `src/api/mcp/__tests__/websuche-308-neue-stufen.test.ts`: die Zeile mit dem Anbieter, Seitentext kann sie nicht fälschen
- `src/components/chat/__tests__/web-sources-and-the-address-card.test.tsx`: Anzeige im Chat, einzeln und zusammengefasst
- `src-tauri/src/commands/search_tier_tests.rs`: „Auto“ nennt den Dienst mit Schlüssel, der scheitert; ein gewähltes Tavily wird als einziger Dienst gefragt, mit genau der dokumentierten Anfrage (rot war hier nur die Form der Anfrage, die Reihenfolge stimmte schon vorher)

Punkt 1 (Erkennung der Frage) sichern die Tests aus `cc6ec763b`.

## Was die Beweis-Session im echten Build prüfen muss

1. LU Engine, lokales Modell, Agent aus, Settings → Search Provider → Tavily, **echter Schlüssel von David**.
2. „When did Dolly Parton die“ senden. Erwartet: ein Suchschritt mit „Searched with Tavily.“, eine Antwort nach den Quellen, und ein Abruf im Tavily-Konto.
3. „search the web: When did Dolly Parton die“ senden. Erwartet: dasselbe.
4. Den Schlüssel absichtlich verfälschen, einmal mit „Tavily“ und einmal mit „Auto“. Erwartet: „Searched with … Tavily did not answer: HTTP 401 (check the API key).“
5. Einen Lauf mit mehreren Suchschritten ansehen: Die Zeile steht auch unter „N steps“.
6. Einmal unter Windows, dem System des Melders.

## Restzweifel

- Kein Lauf mit echtem Tavily-Schlüssel, kein Lauf unter Windows, nicht die Modelldatei des Melders.
- Schlägt Tavily fehl, sucht LU weiter mit einer freien Stufe. Das ist so gewollt, jetzt aber sichtbar.
- Ob die Antwort stimmt, hängt weiter von den Treffern und vom Modell ab.

## Antwortentwurf (nicht gesendet, nur mit Davids Go)

> thanks for testing that, it helped a lot. there were two problems. the chat did not see that a question like yours needs a search, so the model answered from memory. in the next version it searches by itself, and i tested it with your exact question on a local model with agent mode off.
>
> the second one is tavily. when tavily does not answer, for example because it refuses the key, lu quietly used a free search instead and never told you. now the chat shows under every search who answered, and if it was not tavily it says why. "search the web" also always runs a real search now.
>
> i cant say for sure which of these happened on your computer. once you have the new version, ask the same question again and look at the line under the search. if it does not say tavily, please send me that line.
