"""GRBL-1.1-Steuerung für die Genmitsu 3018-PROVer (USB-Seriell, CH340).

- Character-Counting-Streaming (128-Byte-Empfangspuffer der Steuerung)
- Statusabfrage per '?' alle 200 ms
- Jobs mit Pause/Fortsetzen/Stopp, Fehlerbehandlung, Fortschritt und Restzeit
- Echtzeitbefehle (Vorschub-Halt, Reset, Overrides, Jog-Abbruch)
- Dauer-Jog mit Watchdog (stoppt, wenn der Browser keine Lebenszeichen mehr sendet)
"""

import collections
import glob
import re
import threading
import time

try:
    import serial  # pyserial
except ImportError:  # pragma: no cover - nur ohne pyserial (z. B. reine Tests)
    serial = None

RX_BUFFER = 127  # 128 Byte Puffer, ein Byte Reserve

ALARM_TEXT = {
    "1": "Endschalter ausgelöst – Position verloren, bitte Referenzfahrt",
    "2": "Ziel außerhalb des Arbeitsbereichs (Soft-Limit)",
    "3": "Reset während der Bewegung – Position verloren",
    "4": "Taster war vor dem Antasten bereits ausgelöst",
    "5": "Taster hat nicht ausgelöst (Antasten fehlgeschlagen)",
    "6": "Referenzfahrt durch Reset abgebrochen",
    "7": "Referenzfahrt: Tür offen",
    "8": "Referenzfahrt: Endschalter nicht freigefahren",
    "9": "Referenzfahrt: Endschalter nicht gefunden",
    "10": "Referenzfahrt: zweiter Endschalter ausgelöst",
}

ERROR_TEXT = {
    "1": "G-Code-Wort ohne Buchstaben", "2": "Ungültiger Zahlenwert", "3": "$-Befehl nicht unterstützt",
    "8": "Befehl nur im Idle-Zustand erlaubt", "9": "Gesperrt (Alarm) – erst entsperren",
    "11": "Zeile zu lang", "15": "Jog-Ziel außerhalb des Arbeitsbereichs", "16": "Ungültiger Jog-Befehl",
    "20": "Nicht unterstützter G-Code-Befehl", "22": "Vorschub nicht gesetzt",
    "24": "Zwei Befehle derselben Gruppe", "33": "Ungültiges Bewegungsziel",
}

_STATUS_RE = re.compile(r"^<(.*)>$")


def list_ports():
    """Gefundene serielle Ports (USB-Seriell zuerst)."""
    ports = []
    for pat in ("/dev/ttyUSB*", "/dev/ttyACM*", "/dev/serial/by-id/*", "/dev/ttyAMA*"):
        ports.extend(sorted(glob.glob(pat)))
    if serial is not None:
        try:
            from serial.tools import list_ports as lp
            for p in lp.comports():
                if p.device not in ports:
                    ports.append(p.device)
        except Exception:
            pass
    return ports


def clean_line(line):
    """Kommentare/Leerzeichen entfernen, Großschreibung, nicht unterstützte Wörter streichen."""
    line = re.sub(r"\(.*?\)", "", line)
    line = line.split(";", 1)[0]
    line = line.strip().upper().replace(" ", "").replace("\t", "")
    if not line or line == "%":
        return ""
    if line.startswith("$"):
        return line
    # GRBL kennt keinen Werkzeugwechsel: M6 und T-Wörter entfernen
    line = re.sub(r"M0?6(?!\d)", "", line)
    line = re.sub(r"T\d+", "", line)
    return line


class Job:
    def __init__(self, name, text):
        self.name = name
        self.lines = []  # (Zeilennummer im Original, bereinigte Zeile)
        for i, raw in enumerate(text.splitlines()):
            c = clean_line(raw)
            if c:
                self.lines.append((i, c))
        self.total = len(self.lines)
        self.sent = 0
        self.acked = 0
        self.errors = []
        self.state = "ready"  # ready | running | paused | done | stopped | error
        self.message = ""
        self.started = None
        self.finished = None
        self.paused_since = None
        self.paused_total = 0.0

    def elapsed(self):
        if not self.started:
            return 0.0
        end = self.finished or time.time()
        paused = self.paused_total + ((time.time() - self.paused_since) if self.paused_since else 0)
        return max(0.0, end - self.started - paused)

    def as_dict(self):
        el = self.elapsed()
        pct = (self.acked / self.total * 100.0) if self.total else 0.0
        eta = (el / self.acked * (self.total - self.acked)) if self.acked > 20 and self.state == "running" else None
        cur = self.lines[self.acked - 1][0] if 0 < self.acked <= self.total else 0
        return {
            "name": self.name, "state": self.state, "total": self.total, "sent": self.sent,
            "acked": self.acked, "percent": round(pct, 2), "elapsed": round(el, 1),
            "eta": round(eta, 1) if eta is not None else None, "current_line": cur,
            "errors": self.errors[-20:], "error_count": len(self.errors), "message": self.message,
        }


class GrblController:
    def __init__(self, settings_provider=None):
        self._settings = settings_provider or (lambda: {})
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.write_lock = threading.Lock()
        self.ser = None
        self.port = None
        self.connected = False
        self.simulated = False
        self._run = False
        self.pending = collections.deque()
        self.buffered = 0
        self.log = collections.deque(maxlen=1500)
        self.log_seq = 0
        self.grbl_version = ""
        self.grbl_settings = {}
        self.last_probe = None
        self.job = None
        self.job_thread = None
        self.jog_deadline = 0.0
        self.jog_active = False
        self._welcome = threading.Event()
        self.st = self._empty_status()

    # ------------------------------------------------------------------ Status
    @staticmethod
    def _empty_status():
        return {"state": "Getrennt", "sub": "", "mpos": [0.0, 0.0, 0.0], "wpos": [0.0, 0.0, 0.0],
                "wco": [0.0, 0.0, 0.0], "feed": 0.0, "speed": 0.0, "ov": [100, 100, 100],
                "pins": "", "buf": None, "spindle_on": False, "alarm": None, "alarm_text": "",
                "updated": 0.0}

    def status(self):
        with self.lock:
            st = dict(self.st)
            st.update({
                "connected": self.connected, "port": self.port, "simulated": self.simulated,
                "version": self.grbl_version, "queued_bytes": self.buffered,
                "job": self.job.as_dict() if self.job else None, "log_seq": self.log_seq,
                "probe": self.last_probe,
            })
            return st

    def _log(self, kind, text):
        with self.lock:
            self.log_seq += 1
            self.log.append({"n": self.log_seq, "t": time.time(), "k": kind, "m": text})

    def get_log(self, since=0):
        with self.lock:
            return [e for e in self.log if e["n"] > since]

    # --------------------------------------------------------------- Verbinden
    def connect(self, port, baud=115200):
        self.disconnect()
        if port == "SIMULATOR":
            from .simulator import SimSerial
            ser = SimSerial()
            self.simulated = True
        else:
            if serial is None:
                raise RuntimeError("pyserial ist nicht installiert")
            ser = serial.Serial(port, baud, timeout=0.1, write_timeout=2)
            self.simulated = False
        with self.lock:
            self.ser = ser
            self.port = port
            self.connected = True
            self._run = True
            self.pending.clear()
            self.buffered = 0
            self.st = self._empty_status()
            self.st["state"] = "Verbinde"
        self._log("sys", f"Verbunden mit {port} ({baud} Baud)")
        threading.Thread(target=self._reader, daemon=True).start()
        threading.Thread(target=self._poller, daemon=True).start()
        # Arduino startet nach dem Öffnen neu; zur Sicherheit Soft-Reset senden
        time.sleep(0.3 if self.simulated else 2.0)
        self._write(b"\r\n\r\n")
        time.sleep(0.1)
        self._welcome.clear()
        self.realtime(b"\x18")
        if not self._welcome.wait(4.0):
            self._log("err", "Keine Antwort der Steuerung – Port/Baudrate prüfen, Fräse eingeschaltet?")
        return True

    def disconnect(self):
        with self.lock:
            if self.job and self.job.state in ("running", "paused"):
                self.job.state = "stopped"
                self.job.message = "Verbindung getrennt"
            self._run = False
            ser, self.ser = self.ser, None
            was = self.connected
            self.connected = False
            self.pending.clear()
            self.buffered = 0
            self.st = self._empty_status()
            self.cond.notify_all()
        if ser is not None:
            try:
                ser.close()
            except Exception:
                pass
        if was:
            self._log("sys", "Verbindung getrennt")

    def _lost(self, why):
        self._log("err", f"Verbindung verloren: {why}")
        self.disconnect()

    def _write(self, data):
        ser = self.ser
        if ser is None:
            raise RuntimeError("Nicht verbunden")
        with self.write_lock:
            try:
                ser.write(data)
            except Exception as e:
                threading.Thread(target=self._lost, args=(str(e),), daemon=True).start()
                raise RuntimeError(f"Schreibfehler: {e}")

    def realtime(self, byte):
        if self.ser is not None:
            self._write(byte)

    # ------------------------------------------------------------------ Threads
    def _poller(self):
        while self._run:
            try:
                self._write(b"?")
            except Exception:
                break
            if self.jog_active and time.time() > self.jog_deadline:
                self.jog_active = False
                try:
                    self.realtime(b"\x85")
                    self._log("sys", "Dauer-Jog gestoppt (keine Rückmeldung vom Browser)")
                except Exception:
                    pass
            time.sleep(0.2)

    def _reader(self):
        buf = b""
        ser = self.ser
        while self._run and ser is self.ser:
            try:
                data = ser.read(ser.in_waiting or 1)
            except Exception as e:
                if self._run:
                    self._lost(str(e))
                break
            if not data:
                continue
            buf += data
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                line = raw.decode("ascii", "replace").strip()
                if line:
                    try:
                        self._handle(line)
                    except Exception as e:  # nie den Lese-Thread verlieren
                        self._log("err", f"Interner Fehler bei '{line}': {e}")

    # --------------------------------------------------------------- Antworten
    def _handle(self, line):
        m = _STATUS_RE.match(line)
        if m:
            self._parse_status(m.group(1))
            return
        if line == "ok":
            self._ack(None)
        elif line.startswith("error:"):
            self._ack(line[6:])
        elif line.startswith("ALARM:"):
            code = line[6:]
            with self.lock:
                self.st["alarm"] = code
                self.st["alarm_text"] = ALARM_TEXT.get(code, "Alarm")
                if self.job and self.job.state in ("running", "paused"):
                    self.job.state = "error"
                    self.job.message = f"ALARM:{code} – {ALARM_TEXT.get(code, '')}"
                    self.job.finished = time.time()
                    self.cond.notify_all()
            self._log("err", f"ALARM:{code} – {ALARM_TEXT.get(code, '')}")
        elif line.startswith("Grbl "):
            with self.lock:
                self.grbl_version = line.split("[")[0].strip()
                self._welcome.set()
                self.pending.clear()
                self.buffered = 0
                if self.job and self.job.state in ("running", "paused"):
                    self.job.state = "stopped"
                    self.job.message = "Steuerung wurde zurückgesetzt"
                    self.job.finished = time.time()
                self.cond.notify_all()
            self._log("rx", line)
        elif line.startswith("$") and "=" in line:
            k, v = line[1:].split("=", 1)
            with self.lock:
                self.grbl_settings[k.strip()] = v.strip()
        elif line.startswith("[PRB:"):
            try:
                body = line[5:-1]
                coords, ok = body.rsplit(":", 1)
                self.last_probe = {"pos": [float(x) for x in coords.split(",")], "ok": ok == "1", "t": time.time()}
            except Exception:
                pass
            self._log("rx", line)
        else:
            self._log("rx", line)

    def _parse_status(self, body):
        parts = body.split("|")
        with self.lock:
            st = self.st
            state = parts[0]
            st["state"], _, st["sub"] = state.partition(":")
            if st["state"] != "Alarm":
                st["alarm"] = None
                st["alarm_text"] = ""
            wpos = None
            for p in parts[1:]:
                key, _, val = p.partition(":")
                try:
                    if key == "MPos":
                        st["mpos"] = [float(x) for x in val.split(",")[:3]]
                    elif key == "WPos":
                        wpos = [float(x) for x in val.split(",")[:3]]
                    elif key == "WCO":
                        st["wco"] = [float(x) for x in val.split(",")[:3]]
                    elif key == "FS":
                        f, s = val.split(",")[:2]
                        st["feed"], st["speed"] = float(f), float(s)
                    elif key == "F":
                        st["feed"] = float(val)
                    elif key == "Ov":
                        st["ov"] = [int(x) for x in val.split(",")[:3]]
                    elif key == "Bf":
                        st["buf"] = [int(x) for x in val.split(",")[:2]]
                    elif key == "Pn":
                        st["pins"] = val
                    elif key == "A":
                        st["spindle_on"] = "S" in val or "C" in val
                except ValueError:
                    pass
            if "A" not in [p.partition(":")[0] for p in parts[1:]]:
                st["spindle_on"] = False
            if wpos is not None:
                st["wpos"] = wpos
                st["mpos"] = [w + o for w, o in zip(wpos, st["wco"])]
            else:
                st["wpos"] = [m - o for m, o in zip(st["mpos"], st["wco"])]
            st["updated"] = time.time()

    def _ack(self, err):
        with self.lock:
            if not self.pending:
                if err:
                    self._log("err", f"error:{err} {ERROR_TEXT.get(err, '')}")
                return
            entry = self.pending.popleft()
            self.buffered -= entry["n"]
            entry["result"] = err
            if entry.get("event"):
                entry["event"].set()
            job = self.job
            if entry["src"] == "job" and job is not None:
                job.acked += 1
                if err:
                    job.errors.append({"line": entry["lineno"] + 1, "code": err, "text": entry["line"],
                                       "msg": ERROR_TEXT.get(err, "")})
                    self._log("err", f"Zeile {entry['lineno'] + 1}: {entry['line']} → error:{err} "
                                     f"{ERROR_TEXT.get(err, '')}")
                    if self._settings().get("pause_on_error", True) and job.state == "running":
                        job.state = "paused"
                        job.paused_since = time.time()
                        job.message = f"Pausiert wegen error:{err} in Zeile {entry['lineno'] + 1}"
                        try:
                            self._write(b"!")
                        except Exception:
                            pass
            else:
                if err:
                    self._log("err", f"{entry['line']} → error:{err} {ERROR_TEXT.get(err, '')}")
                elif entry["src"] == "console":
                    self._log("ok", f"{entry['line']} → ok")
            self.cond.notify_all()

    # ------------------------------------------------------------------ Senden
    def _queue(self, line, src="console", lineno=0, event=None, abort=None):
        data = (line + "\n").encode("ascii", "replace")
        n = len(data)
        with self.cond:
            while self.connected and self.buffered + n > RX_BUFFER:
                if abort and abort():
                    return False
                self.cond.wait(0.25)
            if not self.connected:
                raise RuntimeError("Nicht verbunden")
            if abort and abort():
                return False
            entry = {"n": n, "src": src, "line": line, "lineno": lineno, "event": event, "result": None}
            self.pending.append(entry)
            self.buffered += n
            try:
                self._write(data)
            except Exception:
                if entry in self.pending:
                    self.pending.remove(entry)
                    self.buffered -= n
                raise
        if src == "console":
            self._log("tx", line)
        return True

    def busy(self):
        return self.job is not None and self.job.state in ("running", "paused")

    def send(self, line, wait=False, timeout=10.0, src="console", force=False):
        """Einzelne Zeile senden (nicht während eines laufenden Jobs)."""
        if self.busy() and not force:
            raise RuntimeError("Während eines laufenden Jobs nicht möglich")
        c = line.strip() if line.strip().startswith("$") else clean_line(line)
        if not c:
            return None
        ev = threading.Event() if wait else None
        self._queue(c, src=src, event=ev)
        if wait:
            if not ev.wait(timeout):
                raise RuntimeError(f"Keine Antwort auf '{c}'")
        return True

    def send_many(self, lines, src="macro"):
        for ln in lines:
            self.send(ln, src=src)

    def read_settings(self):
        with self.lock:
            self.grbl_settings = {}
        self.send("$$", wait=True, timeout=5)
        time.sleep(0.1)
        with self.lock:
            return dict(sorted(self.grbl_settings.items(), key=lambda kv: int(kv[0]) if kv[0].isdigit() else 999))

    # --------------------------------------------------------------------- Jog
    def jog(self, dx=0.0, dy=0.0, dz=0.0, feed=1000.0):
        if self.busy():
            raise RuntimeError("Während eines laufenden Jobs nicht möglich")
        parts = []
        for ax, v in (("X", dx), ("Y", dy), ("Z", dz)):
            if v:
                parts.append(f"{ax}{v:.3f}")
        if not parts:
            return
        self._queue(f"$J=G91G21{''.join(parts)}F{max(1.0, float(feed)):.0f}", src="jog")

    def jog_continuous(self, dx, dy, dz, feed):
        """Dauer-Jog: weite Strecke anfahren, Browser sendet Lebenszeichen, sonst Abbruch."""
        self.jog(dx, dy, dz, feed)
        self.jog_active = True
        self.jog_deadline = time.time() + 0.7

    def jog_keepalive(self):
        if self.jog_active:
            self.jog_deadline = time.time() + 0.7

    def jog_cancel(self):
        self.jog_active = False
        self.realtime(b"\x85")

    # --------------------------------------------------------------------- Job
    def load_job(self, name, text):
        if self.busy():
            raise RuntimeError("Es läuft bereits ein Job")
        with self.lock:
            self.job = Job(name, text)
        self._log("sys", f"Job geladen: {name} ({self.job.total} Zeilen)")
        return self.job

    def start_job(self):
        with self.lock:
            job = self.job
            if job is None:
                raise RuntimeError("Kein Job geladen")
            if not self.connected:
                raise RuntimeError("Nicht verbunden")
            if self.busy():
                raise RuntimeError("Job läuft bereits")
            if self.st.get("state") == "Alarm":
                raise RuntimeError("Steuerung im Alarm – erst entsperren")
            if job.state != "ready":  # erneut starten
                self.job = job = Job(job.name, "\n".join(l for _, l in job.lines))
            job.state = "running"
            job.started = time.time()
        self._log("sys", f"Job gestartet: {job.name}")
        self.job_thread = threading.Thread(target=self._stream, args=(job,), daemon=True)
        self.job_thread.start()

    def _stream(self, job):
        def stopped():
            return job.state in ("stopped", "error") or not self.connected

        try:
            for idx, (lineno, line) in enumerate(job.lines):
                while job.state == "paused" and not stopped():
                    time.sleep(0.05)
                if stopped():
                    return
                if not self._queue(line, src="job", lineno=lineno, abort=stopped):
                    return
                job.sent = idx + 1
            # auf letzte Bestätigungen und Stillstand warten
            while not stopped() and (job.acked < job.total or job.state == "paused"):
                time.sleep(0.05)
            idle_since = None
            while not stopped():
                if self.st.get("state") == "Idle" and self.buffered == 0:
                    idle_since = idle_since or time.time()
                    if time.time() - idle_since > 0.6:
                        break
                else:
                    idle_since = None
                time.sleep(0.1)
            if not stopped():
                with self.lock:
                    job.state = "done"
                    job.finished = time.time()
                    job.message = "Fertig" + (f" ({len(job.errors)} Fehler)" if job.errors else "")
                self._log("sys", f"Job fertig: {job.name} in {job.elapsed():.0f} s")
        except Exception as e:
            with self.lock:
                if job.state not in ("stopped",):
                    job.state = "error"
                    job.message = str(e)
                    job.finished = time.time()
            self._log("err", f"Job abgebrochen: {e}")

    def pause_job(self):
        with self.lock:
            if self.job and self.job.state == "running":
                self.job.state = "paused"
                self.job.paused_since = time.time()
                self.job.message = "Pausiert"
        self.realtime(b"!")

    def resume_job(self):
        with self.lock:
            if self.job and self.job.state == "paused":
                if self.job.paused_since:
                    self.job.paused_total += time.time() - self.job.paused_since
                self.job.paused_since = None
                self.job.state = "running"
                self.job.message = ""
        self.realtime(b"~")

    def stop_job(self):
        with self.lock:
            job = self.job
            if job and job.state in ("running", "paused"):
                job.state = "stopped"
                job.message = "Vom Benutzer gestoppt"
                job.finished = time.time()
            self.cond.notify_all()
        if not self.connected:
            return
        # erst sanft anhalten (Position bleibt erhalten), dann Puffer per Reset leeren
        self.realtime(b"!")
        t0 = time.time()
        while time.time() - t0 < 3.0:
            st = self.st
            if (st["state"] == "Hold" and st["sub"] == "0") or st["state"] in ("Idle", "Alarm"):
                break
            time.sleep(0.05)
        self.soft_reset()
        self._log("sys", "Job gestoppt, Steuerung zurückgesetzt, Spindel aus")

    def soft_reset(self, wait=2.0):
        """Strg-X senden und auf die Begrüßung warten (danach ist der Puffer leer)."""
        self._welcome.clear()
        self.realtime(b"\x18")
        self._welcome.wait(wait)
        with self.lock:
            self.pending.clear()
            self.buffered = 0
            self.cond.notify_all()
