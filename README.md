# CNC-Dashboard-MK1

Weboberfläche für die **SainSmart Genmitsu 3018-PROVer**, die per USB an einem Raspberry Pi hängt.
Die Seite ist im ganzen Netzwerk erreichbar. Sie steuert die Fräse und hat ein eingebautes **CAM**:
Du lädst eine STEP-Datei hoch, und daraus entsteht G-Code für die Fräse.

![Steuerung](docs/screenshot-steuerung.png)

## Funktionen

**Steuerung**
- Positionsanzeige (Werkstück- und Maschinenkoordinaten), Vorschub, Spindel, Zustand
- Verfahren in Schritten (0,01 bis 50 mm) oder dauerhaft, solange die Taste gedrückt ist, auch per Tastatur (Pfeiltasten, Bild↑/↓). Beim Dauer-Verfahren hält die Fräse von selbst an, wenn die Verbindung zum Browser abreißt.
- Nullpunkte X/Y/Z setzen, zum Nullpunkt fahren, auf sichere Höhe fahren
- **Z antasten** mit der Tasterplatte aus dem Kit
- Spindel ein/aus mit Drehzahl, Overrides für Vorschub, Spindel und Eilgang
- Referenzfahrt, Entsperren, Reset (Not-Aus per Software)

**Jobs**
- G-Code hochladen oder aus dem CAM übernehmen. Gespeichert wird auf dem Pi, laden, herunterladen und löschen geht über die Seite.
- Start mit Sicherheitsabfrage, Pause, Fortsetzen, Stopp (erst sanft anhalten, dann Reset)
- Fortschritt, Laufzeit und Restzeit. In der 3D-Vorschau sind erledigte Wege orange markiert, der Fräser wird live angezeigt.
- **Rahmen abfahren**: Die Fräse fährt den Umriss des Jobs in sicherer Höhe ab
- Bei G-Code-Fehlern pausiert der Job automatisch, die Fehlerzeile wird angezeigt

**CAM (STEP → G-Code)**

![CAM](docs/screenshot-cam.png)

- Liest STEP/STP, IGES und STL. Die Geometrie wird im Browser mit OpenCascade (WebAssembly) berechnet, damit der Pi nicht ausgebremst wird.
- Ausrichtung: welche Seite oben liegt, Drehung um Z
- Rohteil mit Maßen, Überstand oben und Rand. Nullpunkt vorne links oder in der Mitte, Z0 ist die Oberkante des Rohteils.
- Bearbeitungen:
  - **Planfräsen**: nimmt den Überstand oben ab
  - **Schruppen**: Ebene für Ebene, mit Aufmaß, Konturgang an den Wänden und Pendel-Rampe beim Eintauchen ins Material
  - **Schlichten**: 3D-Zeilen in X, Y oder beiden Richtungen, für Schaft-, Kugel- und V-Fräser
  - **Kontur ausschneiden**: Außenkontur und Durchbrüche, Gleich- oder Gegenlauf, mit **Haltestegen**
- Pro Werkzeug entsteht eine eigene Datei. GRBL kennt keinen automatischen Werkzeugwechsel, deshalb nach jedem Wechsel Z neu antasten.
- Warnungen, z. B. wenn die Frästiefe größer ist als die Schneidenlänge oder geschlichtet wird, ohne vorher zu schruppen
- Vorschau der Werkzeugwege je Datei, geschätzte Laufzeit. Mit einem Klick auf die Fräse übertragen und laden.

**Profile**

![Profile](docs/screenshot-profile.png)

- **24 mitgelieferte Materialprofile**: Weich-/Hartholz, MDF, Sperrholz, Bambus, Balsa, Kork, Acryl (GS/XT), POM, HDPE, PVC-Hartschaum, PC, ABS, PA, XPS, PU-Blockmaterial, Wachs, Aluminium, Messing, Kupfer, FR4-Platine, Hartpapier
- **10 Werkzeuge**, darunter die V-Stichel 20°/0,1 mm aus dem Kit
- Eigene Profile anlegen, mitgelieferte kopieren und anpassen
- Die Schnittwerte werden passend zum Werkzeug berechnet:
  `Vorschub = Drehzahl × Schneiden × Zahnvorschub` (skaliert mit dem Fräser-Ø), begrenzt durch den Maximalvorschub des Materials und der Maschine.
  `Zustellung = Faktor × Ø`, begrenzt durch die maximale Zustellung. Die Werte sind auf die 3018 mit ihrer 775er-Spindel (10 000 U/min) abgestimmt.

**Sonstiges**
- GRBL-Einstellungen (`$$`) auslesen und ändern, Konsole mit Verlauf
- **Software-Update direkt aus diesem GitHub-Repo** über die Webseite. Vorher wird eine Sicherung angelegt, zu der du jederzeit zurückkehren kannst.
- Eingebauter **GRBL-Simulator**, um die Oberfläche ohne Fräse auszuprobieren

## Installation auf dem Raspberry Pi

1. Raspberry Pi OS (Lite oder Desktop) mit dem Raspberry Pi Imager installieren, im Imager WLAN und SSH einrichten.
2. Per SSH anmelden und installieren:
   ```bash
   sudo apt update && sudo apt install -y git
   git clone https://github.com/Scorch1262/CNC-Dashboard-MK1.git
   cd CNC-Dashboard-MK1
   sudo ./install.sh
   ```
3. Im Browser öffnen: `http://<IP-des-Pi>:8096` oder `http://<hostname>.local:8096`

Das Installationsskript macht Folgendes:
- installiert Python, Flask und pyserial
- entfernt `brltty`, das den CH340-Chip der Fräse blockiert
- schaltet ModemManager ab
- gibt deinem Benutzer Zugriff auf die serielle Schnittstelle
- richtet den Autostart ein (systemd-Dienst `cnc-dashboard`)

Danach verbindet sich das Programm automatisch, sobald die Fräse eingesteckt und eingeschaltet ist.

Nützliche Befehle:
```bash
systemctl status cnc-dashboard      # Status
journalctl -u cnc-dashboard -f      # Log live
sudo ./install.sh --uninstall       # Dienst entfernen
```

## Erste Schritte an der Fräse

1. Fräse einschalten. Oben muss **Verbunden** und **Bereit** stehen. Bei **Alarm** auf *Entsperren* klicken.
2. Unter *Einstellungen → GRBL-Einstellungen* einmal **Auslesen** und prüfen: `$30` (S-Maximum, meist 1000) und `$110`–`$112` (Maximalgeschwindigkeiten). Falls nötig, unter *Maschine* übernehmen.
3. Werkstück spannen (Opferplatte unterlegen, wenn durchgefräst wird) und Fräser einspannen.
4. Fräser über die Ecke **vorne links** (oder die Mitte) des Rohteils fahren, dann **XY = 0**.
5. Tasterplatte auflegen, Klemme an den Fräser, **Antasten**. Die Plattendicke vorher mit dem Messschieber messen und eintragen.
6. Job laden, **Rahmen abfahren**, dann **START**.

## CAM-Ablauf

1. Reiter **CAM** öffnen und die STEP-Datei hineinziehen.
2. Ausrichten: welche Seite oben liegt, Drehung um Z.
3. Rohteil festlegen: *Rohteil an Teil anpassen* oder die echten Maße eintragen. Ist das Rohteil dicker als das Teil, gehört die Differenz in *Überstand oben* und wird mit *Planfräsen* abgenommen.
4. Material wählen. Die Werte jeder Bearbeitung werden automatisch gesetzt und lassen sich danach noch ändern.
5. Bearbeitungen und Werkzeuge auswählen, dann **Werkzeugwege berechnen**.
6. Warnungen lesen, die Vorschau prüfen und **Zur Fräse + laden**.

**Grenzen:** Es wird nur von oben gefräst (3 Achsen). Hinterschneidungen werden nicht ausgeräumt. Bohrungen werden als Kontur gefräst, nicht gebohrt. Innenecken behalten den Radius des Fräsers.

## Wichtige Hinweise

- Die Profilwerte sind **Richtwerte**. Bei einem neuen Material oder Fräser zuerst einen Testschnitt machen und dann ein eigenes Profil anlegen.
- Metall ist auf der 3018 nur in kleinem Maß möglich (Gravur, dünne Bleche, kleine Zustellung, Schmierung).
- Der Reset auf der Webseite ist ein Software-Halt. Für den echten Not-Halt brauchst du den Schalter an der Fräse bzw. den Netzschalter.
- Schutzbrille tragen, Absaugung verwenden, und die Fräse nie unbeaufsichtigt laufen lassen.

## Update

Unter *Einstellungen → Software-Update* auf **Nach Update suchen** klicken, dann **Update installieren**.

- Bei einer Installation per `git clone` läuft das Update über `git pull`, sonst wird das Repo als ZIP geladen.
- Vor der Installation wird geprüft, ob Python-Code und Profile fehlerfrei sind. Erst dann wird ersetzt.
- Deine eigenen Profile, Einstellungen und Jobs im Ordner `data/` bleiben erhalten.
- Die letzten drei Versionen bleiben als Sicherung und lassen sich wiederherstellen.
- Offline geht es auch per **aus ZIP …**.

## Entwicklung & Test ohne Fräse

```bash
pip install flask pyserial
python3 run.py                      # http://localhost:8096 – Port "SIMULATOR" wählen
python3 -m pytest -q tests          # Backend-Tests mit GRBL-Simulator
node tests/cam_test.js              # CAM-Test: STEP → G-Code
```

## Aufbau

```
run.py                         Start (Port 8096, Umgebungsvariable CNC_PORT)
install.sh                     Installation + Autostart auf dem Raspberry Pi
cnc_dashboard/app.py           Flask-Server, REST-API
cnc_dashboard/grbl.py          GRBL-Streaming (Character-Counting), Status, Jobs, Jog
cnc_dashboard/simulator.py     GRBL-Simulator
cnc_dashboard/store.py         Einstellungen, Profile, Jobs (data/)
cnc_dashboard/updater.py       Update aus GitHub mit Sicherung/Rückkehr
cnc_dashboard/defaults/        Mitgelieferte Material- und Werkzeugprofile
cnc_dashboard/static/js/       Oberfläche, CAM-Rechenkern (cam-worker.js), 3D-Ansicht
cnc_dashboard/static/vendor/   three.js, OpenCascade (occt-import-js, WebAssembly)
tests/                         Tests + Test-STEP-Datei
```

## Drittanbieter-Bibliotheken

- [three.js](https://threejs.org) – MIT-Lizenz (`static/vendor/license.three.txt`)
- [occt-import-js](https://github.com/kovacsv/occt-import-js) mit [Open CASCADE Technology](https://dev.opencascade.org) – LGPL-2.1 (`static/vendor/license.occt*.txt`)
