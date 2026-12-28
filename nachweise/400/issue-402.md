# Issue #402: ComfyUI-Installation „83,8 KB/s“

Stand 27.12.2026, Zweig `fix-400-issue-402`, abgezweigt von `kandidat/319` (`60adbc840`).

| Teil | Ergebnis |
|---|---|
| 1. Anzeige: Tempo fällt immer weiter, 100 % ohne fertig zu sein | nachgestellt und **behoben** |
| 2. Warum es beim Melder über eine Stunde dauert | Ursache **eingegrenzt, nicht bewiesen**; Rückfrage und Windows-Prüfung nötig |

## Was der Melder geschrieben hat

Windows 11, RTX 5090. Nach 26 Minuten „121.1 MB / 121.1 MB (100%)“ bei 83,8 KB/s, im Log zuletzt `comfyui_*` und
`comfy_*`. Um 23:29 Uhr am 25.12.: läuft nach über einer Stunde immer noch, den fremden Befehl hat er nicht ausgeführt.
Auf unsere Rückfrage vom 26.12. (LU-Version, Logende, hängt es wieder an derselben Stelle?) gibt es **noch keine
Antwort**. Seine zwei Bilder habe ich nicht geöffnet.

## Teil 1: Ursache in der Anzeige

1. Das Tempo war „alle Bytes geteilt durch die Zeit seit Beginn“. Kam nichts mehr an, fiel die Zahl nur noch.
2. pip nennt seine Pakete einzeln nacheinander, LU zeigte die Summe der **bisher genannten** als Gesamtgröße. 100 % hieß
   also nur „die bisher genannten Pakete“, und das stand nirgends.
3. Der Zähler rechnet auch Lesen von der Festplatte mit. Dieser Vorsprung blieb für alle folgenden Pakete stehen, ein
   neues Paket stand dann schon beim ersten Byte auf 100 %.
4. Beim Einrichten nach dem Download schreibt pip nichts. Die Karte blieb auf 100 % ohne jede Angabe.

## Teil 2: Wo der Melder wirklich stand

**Berechnet (Paketgrößen von PyPI, LU v3.1.7 bis v3.1.9 installieren alle ComfyUI v0.46.0):** Er war nicht nach dem
Download, sondern mitten darin. In der Reihenfolge von pip ergibt sich unter Windows:

| bis einschließlich Paket | Summe |
|---|---|
| `comfyui_frontend_package`, `comfyui_embedded_docs`, `comfy_aimdo`, `comfy_kitchen` | 115,5 MB |
| `comfyui_workflow_templates_json` | **120,1 MB** |
| `comfyui_workflow_templates_media_api` | 215,6 MB |
| alle sechs `..._media_*`-Pakete | 661,7 MB |

LU zählt dazu rund 1 MB kleine Paketbeschreibungen mit (auf dem Mac gemessen: 1,1 MB). 120,1 + 1 = **121,1 MB**, genau
seine Zahl. Der Stand ist also: `..._templates_json` war genannt, das nächste Paket mit 100 MB noch nicht. Es fehlten
mindestens 540 MB. Annahme: Python 3.12, nichts aus dem pip-Zwischenspeicher.

**Belegt im Code:** Solange ein Tempo zu sehen ist, läuft pip selbst; LU setzt es am Ende jedes pip-Laufs auf 0. Es war
also kein späterer Schritt von LU. Für einen pip-Lauf hat LU keine Zeitgrenze (nur „Cancel“); die Prüfungen danach
haben 5 Minuten. pip bricht eine Verbindung ab, wenn 15 Sekunden **gar nichts** kommt, und versucht es neu.

**Vermutet, zwei Möglichkeiten:**
- **a) Die Leitung zu PyPI ist bei ihm wirklich so langsam.** 121 MB in rund 25 Minuten sind 83,8 KB/s, die Zahl kann als
  Durchschnitt also stimmen. Dann dauert allein dieser Teil über zwei Stunden. PyTorch kommt von einem anderen Server und
  kann trotzdem schnell gewesen sein.
- **b) Ein einzelnes Paket tröpfelt oder wird aufgehalten** (Netz, VPN, Virenscanner). Völliger Stillstand ist
  unwahrscheinlich, weil pip dann abbricht.

Ein CUDA- oder RTX-50-Problem ist damit unwahrscheinlich: In diesem Schritt kommen nur ComfyUI-Pakete.

**Was es entscheidet:** die zweite Zahl in seinem **zweiten Bild** (nach über einer Stunde). Ist sie größer als 121,1 MB,
gilt a). Steht dort weiter 121,1 MB, gilt b).

## Geändert

- `install/pip.rs`: Tempo über die letzten 20 Sekunden, nach dem letzten Download keines mehr. Der Vorsprung des Zählers
  endet mit seinem Paket. Der pip-Lauf und die Trainer-Installation nutzen jetzt dieselbe Rechnung.
- `install/pip_unpack.rs` (neu): zählt mit, welches Paket pip gerade einrichtet („Installing package 44 of 86: …“).
- `ComfyStep.tsx`: Balken, MB von MB, Tempo, Restzeit und das Paket, das gerade kommt, mit dem Hinweis, dass die Summe
  noch wachsen kann. „waiting for data“, wenn nichts ankommt. Danach ein eigener Balken für das Einrichten.
- Einstellungen und Downloads-Liste zeigen beim Einrichten dieselbe Zeile.

Keine neue Einstellung, keine neue Abhängigkeit.

## Vorher und nachher

| Prüfung | vorher | nachher |
|---|---|---|
| 10 MB geladen, pip richtet ein | 9,8 MB/s, fällt weiter | kein Tempo |
| zweites Paket genannt, noch kein Byte da | 70 von 70 MB | 50 von 70 MB |

**Echte Installation auf dem Mac:** die ComfyUI-Pakete von v0.46.0, 869 MB von PyPI, in einem Testordner mit eigenem
pip-Zwischenspeicher, über LUs echten pip-Lauf. Die Leitung war gedrosselt und mittendrin absichtlich fast angehalten.
Zweimal vollständig durchgelaufen, beim zweiten Mal in keiner Messung ein Tempo neben dem Einrichten, und der Balken ging
nie zurück. Bei fast stehender Leitung fiel das Tempo binnen 20 Sekunden auf die echten 0,02 MB/s; die alte Rechnung hätte
dort noch über 2 MB/s gezeigt.

Bilder in [issue-402-bilder](issue-402-bilder): `1-download`, `2-leitung-steht-fast`, `3-nach-dem-download`. Sie zeigen die echte
Karte mit den echten Zahlen dieses Laufs. Sie lief im Browser, nicht im fertigen Programm; die Werte kamen über eine
Wegwerf-Brücke aus dem Rust-Lauf. So blieben Davids LU und seine Einstellungen unberührt.

## Tests

- `pip.rs`: `the_speed_does_not_keep_falling_once_the_downloads_are_in`, `a_running_pip_shows_no_speed_while_it_unpacks`,
  `a_counter_that_is_ahead_does_not_fill_the_next_wheel` (alle drei vorher rot)
- `pip_unpack.rs`: drei Tests, Ordneraufbau von Windows und Mac/Linux
- `installer-state.test.ts`, `eine-regel-fuer-bytes.test.ts`, `e2e/comfy-install-after-download-402.spec.ts`

## Für die Beweis-Session (Mac, echter Testbau)

ComfyUI über die Einrichtung in einen leeren Testordner installieren. Beim Download stehen Balken, MB, Tempo, Restzeit und
Paketname. Nach „Installing collected packages“ kein Tempo mehr, dafür „Installing package X of Y“ mit steigendem X.
Dasselbe in Einstellungen und Downloads-Liste. Danach muss ComfyUI starten.

## Für die Windows-Session (purple, NVIDIA)

1. Installation in einen leeren Ordner mit leerem pip-Zwischenspeicher (`PIP_CACHE_DIR` auf einen Testordner). Zeiten von
   Schritt 2 (PyTorch) und Schritt 3 (Pakete) notieren.
2. Steht die Gesamtsumme kurz bei **121,1 MB** (Abweichung unter 0,5 MB), sobald `comfyui_workflow_templates_json` genannt
   ist? Das bestätigt die Rechnung oben.
3. Zeigt der Balken bei einem neu genannten großen Paket nicht sofort 100 %? Der Windows-Zähler ist nur gerechnet, nicht
   auf Windows gemessen.
4. Zählt „Installing package X of Y“ hoch? Dauer mit und ohne Virenscanner-Ausnahme für den Testordner vergleichen.
5. Leitung auf etwa 80 KB/s drosseln: Tempo und Restzeit müssen dazu passen.

## Rückfrage an den Melder, die noch fehlt

Bis zu welcher Gesamtzahl (die zweite MB-Zahl) kam es am Ende, und wuchs sie noch? Nutzt er VPN oder einen anderen
Virenscanner als den von Windows?

## Restzweifel

- Teil 2 ist nicht bewiesen, deshalb „Refs“ und nicht „Fixes“. Wird die Leitung als Ursache bestätigt, hilft LU nur mit
  ehrlicher Anzeige.
- Die Gesamtgröße aller Pakete kennt LU vorab nicht, deshalb wächst sie weiter; das steht jetzt dabei.
- Die Restzeit gilt nur für die bisher genannten Pakete.
- Beim Herunterladen von ComfyUI selbst (Schritt 1, git) ist das Tempo weiter ein Durchschnitt. Hier nicht geändert.
- Außerhalb einer venv steht nur „Installing 86 packages“ ohne Zählung. LUs eigene ComfyUI-Installation nutzt immer eine.

## Antwortentwurf (nur mit Davids Go)

> i looked into this and found out what the numbers meant. the 100% was wrong. it only counted the packages named so far, and at 121 mb there were still more than 500 mb to come. so as far as i can tell your install was still downloading, not stuck after it. sorry for the confusing display.
>
> in 4.0.0 you see which package is being downloaded, the real speed right now and that more packages can follow. after the download you see which package is being installed and how many are left.
>
> what i do not know yet is why it was so slow for you. could you tell me if the second mb number was still growing after an hour, and if you use a vpn or an extra virus scanner?
