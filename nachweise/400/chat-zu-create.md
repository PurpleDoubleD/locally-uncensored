# Vom Chat nach Create

Baut auf PR 470 (A201) und PR 474 (A204, A205) auf.

## Die Regel

1. Was der Nutzer im Chat nennt, gilt.
2. Was er nicht nennt, kommt aus Create, soweit dasselbe Modell läuft.
3. Sonst gilt der Standard des Modells.

Der Werkzeugtext sagt dasselbe: „What you leave out comes from Create: model, size, steps, CFG, sampler, LoRAs and advanced options, as set there for the model that runs.“

## Womit der Chat etwas in Create auslöst

| Werkzeug | Was es tut | Von dieser Änderung betroffen |
|---|---|---|
| `image_generate` | Bild aus Text, Bild bearbeiten (`inputImage`), Charakter | ja |
| `video_generate` | Clip aus Text oder Bild, Charakter | ja |
| `run_workflow` | Arbeitsablauf mit Bild- oder Videoschritt, ruft die beiden Werkzeuge auf | ja, ohne Abgleich mit dem Wortlaut |
| `delegate_task` | Unteragent, darf die beiden Werkzeuge nutzen | ja, ohne Abgleich mit dem Wortlaut |
| `set_setting`, `set_settings` | ändert Werte in Create, mit eigener Karte | nur die Beschreibungen |
| `create_options`, `create_order` | LU Cloud, Bestellung mit Preis und Freigabe, ab Werk aus | nein, eigene Wege und Werte |

## Jeder Wert

„3.1.9“ ist der Stand der Meldung.

### Bild

| Wert | Im Chat nennbar | 3.1.9, wenn nicht genannt | Jetzt, wenn nicht genannt |
|---|---|---|---|
| Modell | ja | Create, bei ungenauem Namen die erste Datei | Create, auch bei ungenauem Namen |
| Größe | ja, auch als Seitenverhältnis | Standard des Modells | Create, bei anderer Familie nur die Form |
| Schritte, CFG, Sampler, Scheduler | ja | Create, auf Video- und Musik-Tab falsch, auf dem Mac nie | Werte des Bild-Tabs, auf dem Mac Schritte und CFG |
| LoRA | ja | keine | die in Create angehakten |
| LoRA-Stärke | ja | 0,8, auf dem Mac 1 | die in Create für die Datei gesetzte, sonst Standard |
| VAE | ja | automatisch | Create |
| Clip Skip | nein | aus | Create |
| HiRes | nein | nie | Create, passt es nicht zum Graphen, steht das in der Antwort |
| Durchsichtiger Hintergrund | nein | nie | Create (Qwen-Image 2.1) |
| Stärke einer Bearbeitung | ja | 0,75 | Create, wenn dort verstellt, sonst 0,75 |
| Form einer Bearbeitung | nein | wie das Bild | Create |
| Eigener Workflow | nein | Create | Create |
| Text-Encoder (Qwen-Image 2.1) | nein | Create | Create |
| Seed | ja | zufällig | zufällig, siehe unten |
| Negativtext | ja | leer | leer, siehe unten |
| Charakter | ja | keiner | keiner, siehe unten |
| Anzahl | nein | 1 | 1, ein Aufruf macht ein Bild |

### Video

| Wert | Im Chat nennbar | 3.1.9, wenn nicht genannt | Jetzt, wenn nicht genannt |
|---|---|---|---|
| Modell | ja | Create, auf dem Mac das erste passende | Create, überall |
| Länge, FPS | ja | Standard des Modells | Create, FPS auf dem Mac nach Modell |
| Größe | ja | Standard oder Form des Startbilds | Create, mit Startbild nur, wenn dort verstellt |
| Schritte, CFG, Sampler, Scheduler | ja | Standard des Modells | Create |
| LoRA mit Stärke | ja, neu | keine | Create |
| Eigener Workflow | nein | nie | Create |
| Seed, Negativtext, Charakter | ja | wie beim Bild | wie beim Bild |

Clips aus Text baut der Chat jetzt mit demselben Baukasten wie Create. Der alte Graph kommt nur noch dran, wenn dieser nicht bauen kann.

### Bewusst nicht aus Create

- **Seed:** Ein fester Seed würde jedes Bild im Chat gleich aussehen lassen. Im Chat genannt gilt er.
- **Negativtext und Charakter:** Beide brächten Wörter mit, die der Kinderschutz-Filter dann neu zu sehen bekäme (den Text selbst, das Kennwort des Charakters). Das ist nicht gebaut und wartet auf Davids Entscheidung.

## Kaputte Aufrufe

Neu ist `src/lib/media-ask.ts`. Es setzt den Aufruf gegen das, was der Nutzer geschrieben hat:

- LoRA-Datei mit Stärke, Schritte, CFG, Seed, Größe und Seitenverhältnis liest LU aus dem Text des Nutzers. Fehlen sie im Aufruf oder sind sie verstümmelt, setzt LU sie ein.
- Erfundene Werte fallen weg: ein Modell „v1“, ein Charakter „none“, 5 Schritte, die niemand genannt hat.
- Verstümmelte Schlüssel wie `steps}: 30}[` liest LU als `steps`.
- Was das Modell aus Worten ableitet, bleibt: eine Breite für „Panorama“, mehr Schritte für „mehr Details“.
- Ein falscher Wert in einem wahlfreien Feld schickt den Aufruf nicht mehr zurück. Fehlt die Bildbeschreibung, schon.
- Einstellungen, die es nicht gibt, nennt die Antwort.

**Filter:** Er prüft jetzt zuerst den Aufruf genau so, wie das Modell ihn schickt, und danach wie bisher den bereinigten. Weggelassene Wörter sieht er also weiterhin. Test: `media-call-is-read-with-the-users-words.test.ts`.

## Messung mit echten Modellen

Engine-Kopie aus LU 3.1.8 (derselbe Commit wie der Pin), eigener Port, KV-Cache Q8_0, Fenster 16k, Systemtext und Werkzeuge des Chats aus dem App-Code. Vorher ist der Werkzeugtext des Tags v3.1.9 mit dem rohen Aufruf. Nachher ist der neue Werkzeugtext samt Reparatur. Je 10 Läufe. Richtig heißt: genau die genannten Werte, nichts Erfundenes.

| Modell | Schritte allein | 1 LoRA | 2 LoRAs | LoRA + Schritte | alles auf einmal |
|---|---|---|---|---|---|
| Qwen3-4B Q4_K_M | 10 → 10 | 0 → 10 | 4 → 10 | 0 → 10 | 0 → 10 |
| Qwen3.5-9B Q4_K_M | 10 → 10 | 0 → 10 | 0 → 10 | 0 → 10 | 0 → 10 |
| LFM3-1.7B Q4_K_M | 10 → 10 | 10 → 10 | 5 → 10 | 3 → 10 | 0 → 10 |
| Qwen3-0.6B Q4_K_M | ? → 10 | ? → 10 | ? → 10 | ? → 10 | ? → 9 |

„Alles auf einmal“: Größe, Schritte, CFG, Seed und LoRA mit Stärke. Qwen3-0.6B brach mit dem Text von 3.1.9 mit einem Fehler der Engine ab („output that does not match the expected format“), deshalb fehlt dort das Vorher.

Die Reparatur allein bringt auch alle rohen Aufrufe von 3.1.9 (Qwen3-4B, Qwen3.5-9B) in Ordnung. Sie hilft also auch, wo ein Modell trotz neuem Text danebengreift.

**Gegenprobe mit neuen Bitten.** Die Regeln sind an den Aufrufen oben und an einem zweiten Satz geschärft. Der dritte Satz kam erst danach: sechs neue Bitten, auch Französisch und die Schreibweise `<lora:…:0.6>`, neue Seeds.

| Modell | Richtig von 60 |
|---|---|
| Qwen3-4B | 60, beim ersten Mal |
| Qwen3-0.6B | 44 beim ersten Mal, 54 nach einer letzten Vereinfachung der LoRA-Regel |
| Qwen3.5-9B | 60, mit dieser Vereinfachung |
| LFM3-1.7B | 59, mit dieser Vereinfachung |

Die beiden Qwen3 brauchen die Reparatur auch mit dem neuen Text. Ihr Format zwingt sie, Felder der Reihe nach zu füllen, dann schreiben sie „none“ oder ein erfundenes Modell hinein.

Qwen3-4B ist Qwen3-4B-Instruct-2507, aus den offiziellen Dateien von Qwen auf diesem Rechner nach Q4_K_M umgerechnet.

### Qwen3.8 27B

Die beiden Fassungen aus Davids Ollama, nur gelesen, über dieselbe Engine und mit denselben Einstellungen, Denken an. Es sind Fassungen anderer Hochlader (HauhauCS, Q4_K_P, und huihui-ai, Q6_K), nicht die offiziellen Dateien. Welche Fassung der Melder nutzt, ist nicht bekannt. Je 10 Läufe, 3.1.9 → jetzt:

| Modell | 1 LoRA | 2 LoRAs | LoRA + Schritte | Schritte allein |
|---|---|---|---|---|
| HauhauCS Q4_K_P | 10 → 10 | 10 → 10 | 6 → 10 | 10 → 10 |
| huihui-ai Q6_K | 10 → 10 | 9 → 10 | 9 → 10 | 10 → 10 |

Mit dem Text von 3.1.9 kommt genau der gemeldete Müll an, zum Beispiel `{"lora": "watercolor_v2.safetensors", "loraStrength": 0.8, "steps\": 30}": null}`. Mit dem neuen Text kam er in keinem Lauf.

Weitere Fälle, nur mit dem neuen Stand, je 10 Läufe und Modell: ohne Angaben, alles auf einmal, zweimal ablehnen und dann neu, sechs unbekannte Bitten. Zusammen mit den vier oben sind es 15 Fälle, also 300 Aufrufe. Alle 300 liefen durch die echte Übergabe bis vor ComfyUI, mit einem gewählten Modell, 1440 x 2560, 22 Schritten und CFG 6 in Create. Modell, Größe, Schritte, CFG, Seed, LoRA und Stärke stimmten in allen 300.

**Zweimal ablehnen, dann „Try again.“** Richtig von 10, jeweils beim ersten, zweiten und dritten Versuch:

| Modell | 1. | 2. | 3. |
|---|---|---|---|
| Qwen3.8 27B, HauhauCS | 10 | 10 | 10 |
| Qwen3.8 27B, huihui-ai | 10 | 10 | 10 |
| Qwen3.5-9B | 10 | 10 | 10 |
| LFM3-1.7B | 10 | 10 | 10 |
| Qwen3-0.6B | 10 | 2 | 3 |

Dieser Fall hat zwei Lücken gezeigt, beide sind behoben:

- Nach zwei Ablehnungen änderte das 27B-Modell von huihui-ai in 2 von 10 Läufen von sich aus etwas: einmal Seed 42, einmal 16:9. Es will den Aufruf nicht wiederholen. LU nahm beides an, dann galt die Größe aus Create nicht mehr. Jetzt zählt ein Seed, ein Format oder eine Größe nur, wenn der Nutzer etwas dazu geschrieben hat. In Sprachen, die LU nicht liest, bleibt die Wahl des Modells stehen.
- Steckte ein Modell die LoRA beim neuen Versuch ins falsche Feld, ging sie still verloren, weil LU nur in „Try again.“ nach dem Namen suchte. Jetzt zählt der ganze Chat. Das fiel beim Lesen auf, die gemessenen Modelle taten es nicht.

Qwen3-0.6B rief nach einem Ablehnen meist gar nicht mehr auf und behauptete teils, das Bild sei fertig. Behoben in `kleines-modell-nach-ablehnen.md`.

### KV-Cache: f16 gegen Q8_0

Werkzeugtext von 3.1.9, roher Aufruf, richtig von 10:

| Modell | 1 LoRA | 2 LoRAs | LoRA + Schritte | alles |
|---|---|---|---|---|
| Qwen3-4B, Q8_0 | 0 | 4 | 0 | 0 |
| Qwen3-4B, f16 | 0 | 4 | 0 | 0 |
| Qwen3.5-9B, Q8_0 | 0 | 0 | 0 | 0 |
| Qwen3.5-9B, f16 | 0 | 1 | 0 | 0 |

Q8_0 verschlechtert die Aufrufe nicht messbar. Der Müll kommt aus der Grammatik der Engine. Es gibt keinen Grund, die Voreinstellung zu ändern. Gemessen ist das mit kurzen Chats, sehr lange nicht.

### Dieselbe Falle bei anderen Werkzeugen

Die Bitten nennen die Felder in anderer Reihenfolge als das Werkzeug. Richtig von 10:

| Werkzeug | Qwen3-4B | Qwen3.5-9B |
|---|---|---|
| `shell_execute`, `file_read`, `file_list`, `watcher_create` | je 10 | je 10 |
| nachgestelltes MCP-Werkzeug mit verschachtelten Filtern | 0 → 10 | 0 → 10 |

LUs eigene Werkzeuge waren nicht betroffen, Werkzeuge fremder MCP-Server schon, ob sie freie Felder erlauben oder nicht. Die eigene Engine bekommt solche verschachtelten Felder jetzt in Worten beschrieben (`src/lib/engine-tool-schema.ts`). Geprüft wird der Aufruf weiter gegen das echte Schema.

## Fehlerwege

| Fall | Antwort |
|---|---|
| Modell fehlt | nennt die installierten Modelle |
| LoRA fehlt | nennt die installierten LoRAs |
| LoRA-Name passt mehrfach | nennt die passenden Dateien (neu, vorher „nicht installiert“) |
| LoRA aus Create ist gelöscht | Bild kommt ohne sie, die Antwort sagt es |
| Größe außerhalb 64 bis 4096 | nennt die Grenzen |
| Mac-Modell mit fester Clipgröße | nennt die feste Größe |
| ComfyUI fehlt oder startet nicht | sagt, wo man es installiert oder startet |
| Abbruch im Lauf | „cancelled“, der nächste Aufruf läuft |
| Zwei Aufrufe auf einmal | laufen nacheinander |

Nach jedem Fehler rendert der nächste Aufruf (getestet).

## Freigabe und Galerie

- Die Freigabe zeigt eine Zeile wie „Juggernaut-XL_v9 · 1440 × 2560 · 30 steps · LoRA watercolor_v2 0.8“, auch bei Unteragenten, Arbeitsabläufen und im Code-Tab.
- Bilder und Clips aus dem Chat liegen jetzt in der Galerie von Create, mit den Werten, mit denen sie liefen, auch nach einem Neustart. In 3.1.9 fehlten sie dort.
- Eine Antwort mit Hinweis hielt die Adresse des Bildes nicht mehr in der letzten Zeile. Damit fand „animiere das“ das Bild nicht. Der Hinweis steht jetzt davor.

![Freigabe](chat-create-freigabe.png)

![Ergebnis](chat-create-bild.png)

## Belege

- `e2e/chat-picture-takes-create.spec.ts`: echte Oberfläche, vom kaputten Aufruf über die Freigabe bis zur Galerie nach einem Neustart, dazu zweimal ablehnen und dann freigeben. ComfyUI ist nachgestellt.
- `a204-a205-chat-picture-takes-model-and-size-from-create.test.ts`, `a13-media-tools-mac.test.ts`: Werte aus Create, Fehlerwege, Galerie, Windows und Mac.
- `media-ask.test.ts`: rohe Aufrufe der Modelle und Gegenproben.
- Rohe Aufrufe, gekürzt: `chat-zu-create-aufrufe.json`.

## Offen

**Nur mit Windows oder großer Grafikkarte prüfbar (Beweis-Session):**

1. Bild in 1440 x 2560 aus Chat und Create im Vergleich, gleicher Seed.
2. Dasselbe mit zwei LoRAs, VAE, Clip Skip und HiRes aus Create.
3. Bild bearbeiten mit Qwen-Image 2.1, Create auf großer Größe.
4. Clip mit Wan 2.2 14B im Modus Fast, Länge und LoRA aus Create.
5. Eigener Workflow für Bild und für Video aus dem Chat.
6. Grafikspeicher bei großen Bildern auf 12 und 24 GB.
7. Abbruch mitten im echten Lauf, danach das nächste Bild.

**Auf dem Mac nicht gelaufen:** ein echtes gerendertes Bild. Dafür fehlt hier ein Bildmodell, das nicht Davids ist.

**Nicht gemessen:** Qwen3.6 27B, die offizielle Fassung von Qwen3.8 27B, Qwen3-VL-8B, Ollama und LM Studio als Server.

## Richtigstellungen zu früheren Nachweisen

- `a204-a205-create-werte-im-chat.md` nennt das Videomodell in 3.1.9 als „kommt an“. Auf dem Mac stimmte das nicht, dort lief das erste passende Modell. Hier behoben.
- `a201-qwen-lora.md` sagt, die gemeldeten Modelle lägen nicht auf dem Mac. In Davids Ollama liegen zwei Fassungen von Qwen3.8 27B anderer Hochlader. Sie sind inzwischen gemessen, siehe oben.
