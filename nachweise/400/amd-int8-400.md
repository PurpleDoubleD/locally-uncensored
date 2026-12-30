# GH #400: int8-Modelle auf AMD-Karten ohne int8-Rechenart

Stand 30.12.2026, Zweig `fix-400-amd-int8-400`, baut auf PR 433 auf.

## Ursache
- PyTorch multipliziert int8 auf jeder AMD-Karte über **hipBLASLt**. Für RDNA 2 (RX 6000, gfx103x) und älter liefert AMD dort keine Rechenkerne mit. Der erste Aufruf von `torch._int_mm` endet in `HIPBLAS_STATUS_INVALID_VALUE`. Quelle: PyTorch #204634, offen, der Fix (PR 204647) ist nicht übernommen.
- ComfyUI v0.46.0, unsere gepinnte Version, fragt das bei AMD nicht ab (`supports_int8_compute`). Auf dem Mac nimmt es für dieselben Dateien einen Umweg: Die Gewichte bleiben int8 im Speicher, jede Schicht wird erst zum Rechnen in Gleitkomma umgewandelt. Diesen Umweg gibt es also schon, er wird auf AMD nur nicht genommen. ComfyUI-PR 17919 will das ändern, ist aber offen.
- **Zweite Stelle, die in keinem der Vorschläge steht:** Den int8-Video-Decoder von MiniMax H3 baut ComfyUI ganz ohne diese Abfrage (`comfy/sd.py`, Zeile 1064), ebenso zwei Text-Teile für Musik. Mit dem Vorschlag aus dem Issue käme der Melder durch das Sampling und bräche beim Dekodieren mit demselben Fehler ab.

Betroffen ist der ROCm-Weg, unter Linux und Windows. DirectML kennt ComfyUI v0.46.0 nicht mehr. ZLUDA und Vulkan benutzt LU für ComfyUI nicht.

## Der Fix
LU gibt jedem ComfyUI, das es selbst startet, auf Rechnern mit AMD-Karte ein eigenes kleines Paket mit (`src-tauri/resources/comfy_nodes/lu_amd_int8`, übergeben in `comfy_int8.rs`):
- Es fragt die Karte einmal, ob sie int8 multiplizieren kann. Kann sie es, ändert sich nichts.
- Kann sie es nicht, nimmt ComfyUI für alle int8-Formate den Umweg, auch im Video-Decoder.
- Der Nutzer stellt nichts ein. Am ComfyUI-Ordner ändert LU nichts, das Paket liegt in LUs Datenordner.
- Behebt ComfyUI es eines Tages selbst, stört das Paket nicht.
- Kein fremder Code übernommen, keine neue Abhängigkeit.

## Was läuft, was nicht
| | |
|---|---|
| int8-Modelle in einem ComfyUI, das LU startet (MiniMax H3, LTX 2.5, Qwen-Image 2.1 und andere) | laufen über den Umweg |
| ComfyUI, das der Nutzer selbst startet, oder auf einem anderen Rechner | bricht weiter ab, LU sagt, was zu tun ist |
| fp16-, bf16-, fp8- und GGUF-Modelle | waren nie betroffen |

**Tempo:** Laut Messungen anderer im ComfyUI-PR 17919 kostet der Umweg auf einer RX 6900 XT fast nichts (2,71 s je Schritt gegen 2,68 s mit bf16). MiniMax H3 selbst ist auf diesen Karten trotzdem sehr langsam: Ein Nutzer mit RX 6900 XT nennt rund 5 Stunden für 2 Sekunden Video (ComfyUI #18693). Mit 8 GB ist das nicht besser zu erwarten.

**RX 6400 bis 6750 XT:** Für sie enthält das offizielle Linux-Paket von PyTorch gar keine Rechenkerne (`torch_wheels.rs`), LU rechnet dort sonst auf dem Prozessor. Der Melder (RX 6650 XT) hat also einen eigenen Weg eingerichtet, sonst sähe er diesen Fehler nicht. Mit diesem Weg greift das Paket ebenso.

## Belege
Nachgestellt ist nur die Karte: PyTorch gilt als ROCm-Bau, und `torch._int_mm` bricht mit der Zeile des Melders ab. ComfyUI v0.46.0 (Commit a277b5bf) und comfy-kitchen 0.2.41 sind echt und unverändert.

Skript `amd-int8-400-probe.py`:

| | Sampling | Video-Decoder H3 |
|---|---|---|
| ComfyUI, wie es ist | bricht ab | bricht ab |
| Vorschlag aus dem Issue | läuft | **bricht ab** |
| Paket von LU | läuft, 0,8 % Abweichung zu Gleitkomma | läuft |
| Paket von LU, Karte kann int8 | läuft nativ, 1,1 % Abweichung | läuft nativ |

Dazu ein echter ComfyUI-Server mit einem winzigen, selbst erzeugten int8-Decoder: ohne das Paket `HIPBLAS_STATUS_INVALID_VALUE` in VAEDecode, mit dem Paket 5 Bilder. Das Paket kam dabei über dieselbe Datei hinein, die LU schreibt.

Auf echten Karten haben andere die Abfrage und den Umweg geprüft (ComfyUI-PR 17919): gfx1030 unter Linux mit LTX 2.5, Qwen-Image 2.1, Anima und Z-Image int8, die Abfrage allein auch auf gfx1031 unter Windows. LUs Paket selbst lief auf keiner.

## Nur auf einer RX 6000 prüfbar (Beweis-Session)
1. ComfyUI aus LU starten, ein int8-Modell rechnen, zum Beispiel Qwen-Image 2.1. Im ComfyUI-Protokoll steht einmal `LU: cuda:0 cannot multiply int8`, und das Bild kommt.
2. MiniMax H3 mit kurzem Clip und kleiner Größe: Der Lauf kommt durch Sampling **und** Dekodieren. Bei 8 GB kann der Speicher trotzdem nicht reichen.
3. Eine RX 7000 oder 9000: Die Zeile steht nicht im Protokoll, das Tempo ist wie vorher.

Testreihen: Rust 4144 grün, clippy sauber. vitest 29.640 grün, `tsc -b` und eslint sauber. Oberflächen-Test der Meldung grün. Gegenproben: ohne den ersten Haken 2, ohne den zweiten 1 und ohne die Übergabe beim Start 1 Test rot. Alles auf dem Mac, ein eigener Bau für Windows oder Linux lief nicht.
