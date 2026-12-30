# GH #270: Das Handy weckt die Chat-Engine am Rechner

Stand 30.12.2026, Zweig `fix-400-remote-wake-engine-270` von `kandidat/319` (3b671c504).
Geprüft mit Tests und der Handy-Oberfläche im Browser. **Nichts lief auf einem echten Handy oder mit einem echten Modell.**

## Was vorher geschah
Seit 3.1.4 stieß das Handy das Laden der LU Engine schon an, mehr aber nicht:
- Die Nachricht endete mit einem Fehler und musste neu gesendet werden, solange die Engine lud war Senden gesperrt.
- Scheiterte der Start, sagte das Handy endlos „lädt“. Der Grund stand nur im Protokoll am Rechner.
- Eine schlafende Ollama wurde nie gestartet.
- Ohne gemerktes Modell geschah nichts.
- Kam die Engine auf einem anderen Port hoch, fragte Remote weiter den alten.

## Was jetzt geschieht
1. Nachricht oder Verbindung vom Handy, die Engine schläft: LU startet sie. Modell: das vom Handy genannte, dann das der Freigabe, dann das zuletzt am Rechner gewählte, sonst ein installiertes.
2. Das Handy bleibt verbunden und zeigt „startet“, „lädt das Modell“ oder „macht erst ein Bild oder Video fertig“.
3. Die Nachricht geht danach von selbst raus, genau einmal, auch im Agentenmodus. Stop beendet das Warten.
4. Scheitert der Start, steht der Grund auf dem Handy, dazu „Try again“. Ordner und Adressen des Rechners sind herausgenommen.
5. Ollama startet LU nur auf diesem Rechner am üblichen Port 11434. LM Studio, andere Server und andere Rechner bleiben unberührt.
6. Geteilte Chats: Die LU Engine lud dort schon über den normalen Sendeweg. Neu sind der Start von Ollama und die Anzeige „lädt“.
7. Die Handy-Webseite des Rechners (`/mobile`) wartet ebenso.

LU startet nichts gegen eine Wahl am Rechner: Cloud-Modus, abgeschaltete LU Engine oder abgeschaltetes Ollama werden auf dem Handy genannt.

## Sicherheit
- Kein neuer Netzweg. Geweckt wird nur über `/api/chat` und `/api/tags`, beide hinter der Sitzungsprüfung.
- Ein Test mit echtem Server zeigt: ohne Anmeldung und mit falschem Token kommt 401, und das Fenster wird nicht gefragt.
- Das Handy nennt höchstens einen Modellnamen. Geladen wird nur, was in der Liste der installierten Modelle steht.
- Höchstens eine Frage an das Fenster in zehn Sekunden, ein Start zur selben Zeit.
- Der neue interne Befehl `remote_engine_wake_report` ist auf dem Handy gesperrt.

## Tests
- vitest 29.654 grün, 0 rot. Rust 4147 grün, 0 rot. clippy sauber für Mac und das Ziel Windows (Windows nur geprüft, nicht ausgeführt).
- Handy-Oberfläche im Browser: Remote, geteilte Chats und versiegelter Kanal grün, mit einem neuen Test für den ganzen Ablauf.
- Desktop-Browsertests zu Remote: 13 grün, 2 rot (`remote-memory.spec.ts:85`), auch auf `kandidat/319` als rot bekannt.
- Gegenprobe: 23 der neuen und geänderten Tests sind mit dem alten Code rot, darunter der Fehlerweg.

## Nur mit echtem Handy zu zeigen
1. LU am Rechner, Handy gekoppelt, Bild am Rechner erzeugen, danach vom Handy schreiben: Text „lädt“, dann die Antwort ohne neues Tippen.
2. Dasselbe während das Bild noch rechnet.
3. Ollama beenden, dann vom Handy schreiben (Rechner mit Ollama als Anbieter).
4. Modelldatei umbenennen: Der Grund steht auf dem Handy.
5. Während des Ladens die App verlassen und zurückkommen: Die Nachricht geht bei der Rückkehr raus. Beendet das System die App ganz, bleibt sie mit „Try again“ stehen.
6. Unterwegs über den Tunnel, nicht nur im WLAN.
7. Windows mit der AMD-Karte des Melders (RX 9070 XT).
