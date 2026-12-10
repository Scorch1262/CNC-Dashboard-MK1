"""Einfacher GRBL-1.1-Simulator (ersetzt die serielle Schnittstelle).

Zum Ausprobieren der Weboberfläche ohne Fräse: Port "SIMULATOR" wählen.
Bildet Empfangspuffer, Planer (15 Blöcke), Bewegungszeit, Feed-Hold, Reset, Jog,
Nullpunkte (G10 L20), Antasten (G38.2), Overrides und $-Einstellungen nach.
"""

import collections
import math
import os
import re
import threading
import time

SPEEDUP = float(os.environ.get("CNC_SIM_SPEEDUP", "1"))

DEFAULT_SETTINGS = {
    "0": "10", "1": "25", "2": "0", "3": "2", "4": "0", "5": "0", "6": "0", "10": "1", "11": "0.010",
    "12": "0.002", "13": "0", "20": "0", "21": "0", "22": "0", "23": "0", "24": "25.000", "25": "500.000",
    "26": "250", "27": "1.000", "30": "1000", "31": "0", "32": "0", "100": "800.000", "101": "800.000",
    "102": "800.000", "110": "1000.000", "111": "1000.000", "112": "600.000", "120": "30.000",
    "121": "30.000", "122": "30.000", "130": "300.000", "131": "180.000", "132": "45.000",
}

_WORD = re.compile(r"([A-Z])([-+]?\d*\.?\d+)")


class SimSerial:
    def __init__(self):
        self.lock = threading.RLock()
        self.out = bytearray()
        self.rx = bytearray()
        self.planner = collections.deque()
        self.mpos = [0.0, 0.0, 0.0]
        self.wco = [0.0, 0.0, 0.0]
        self.state = "Idle"
        self.hold = False
        self.alarm = False
        self.feed = 0.0
        self.spindle = 0.0
        self.spindle_on = False
        self.ov = [100, 100, 100]
        self.modal_abs = True
        self.modal_feed = 500.0
        self.settings = dict(DEFAULT_SETTINGS)
        self.wco_counter = 0
        self.open = True
        self.in_jog = False
        self._emit("\r\nGrbl 1.1f ['$' for help]\r\n")
        threading.Thread(target=self._exec, daemon=True).start()
        threading.Thread(target=self._parser, daemon=True).start()

    # --------------------------------------------------- pyserial-Schnittstelle
    @property
    def in_waiting(self):
        with self.lock:
            return len(self.out)

    def read(self, n=1):
        end = time.time() + 0.1
        while time.time() < end:
            with self.lock:
                if self.out:
                    data = bytes(self.out[:n])
                    del self.out[:n]
                    return data
            time.sleep(0.005)
        return b""

    def write(self, data):
        with self.lock:
            for b in data:
                if b == 0x3F:  # ?
                    self._report()
                elif b == 0x21:  # !
                    if self.planner or self.state in ("Run", "Jog"):
                        self.hold = True
                elif b == 0x7E:  # ~
                    self.hold = False
                elif b == 0x18:
                    self._reset()
                elif b == 0x85:
                    if self.in_jog:
                        self.planner.clear()
                        self.in_jog = False
                elif 0x90 <= b <= 0x9D:
                    self._override(b)
                elif b in (0x0D,):
                    continue
                else:
                    self.rx.append(b)
        return len(data)

    def close(self):
        self.open = False

    # ----------------------------------------------------------------- intern
    def _emit(self, s):
        with self.lock:
            self.out.extend(s.encode())

    def _override(self, b):
        f, r, s = self.ov
        if b == 0x90: f = 100
        elif b == 0x91: f += 10
        elif b == 0x92: f -= 10
        elif b == 0x95: r = 100
        elif b == 0x96: r = 50
        elif b == 0x97: r = 25
        elif b == 0x99: s = 100
        elif b == 0x9A: s += 10
        elif b == 0x9B: s -= 10
        self.ov = [max(10, min(200, f)), r, max(10, min(200, s))]

    def _reset(self):
        moving = self.state in ("Run", "Jog") and not self.hold
        self.planner.clear()
        self.rx.clear()
        self.hold = False
        self.spindle_on = False
        self.in_jog = False
        self.state = "Idle"
        if moving:
            self.alarm = True
            self._emit("ALARM:3\r\n")
        self._emit("\r\nGrbl 1.1f ['$' for help]\r\n")

    def _report(self):
        if self.alarm:
            st = "Alarm"
        elif self.hold:
            st = "Hold:0" if True else "Hold:1"
        elif self.planner:
            st = "Jog" if self.in_jog else "Run"
        else:
            st = "Idle"
        self.state = st.split(":")[0]
        s = f"<{st}|MPos:{self.mpos[0]:.3f},{self.mpos[1]:.3f},{self.mpos[2]:.3f}|Bf:{15 - len(self.planner)},{128 - len(self.rx)}" \
            f"|FS:{self.feed if self.planner and not self.hold else 0:.0f},{self.spindle if self.spindle_on else 0:.0f}"
        self.wco_counter += 1
        if self.wco_counter % 10 == 1:
            s += f"|WCO:{self.wco[0]:.3f},{self.wco[1]:.3f},{self.wco[2]:.3f}"
        if self.wco_counter % 10 == 2:
            s += f"|Ov:{self.ov[0]},{self.ov[1]},{self.ov[2]}"
        if self.spindle_on:
            s += "|A:S"
        self._emit(s + ">\r\n")

    def _parser(self):
        while self.open:
            line = None
            with self.lock:
                if b"\n" in self.rx and len(self.planner) < 15:
                    i = self.rx.index(b"\n")
                    line = self.rx[:i].decode(errors="replace").strip()
                    del self.rx[:i + 1]
            if line is None:
                time.sleep(0.003)
                continue
            if line:
                self._exec_line(line.upper())

    def _exec_line(self, line):
        with self.lock:
            if line == "$$":
                for k, v in sorted(self.settings.items(), key=lambda kv: int(kv[0])):
                    self._emit(f"${k}={v}\r\n")
                self._emit("ok\r\n")
                return
            if line == "$X":
                self.alarm = False
                self._emit("[MSG:Caution: Unlocked]\r\nok\r\n")
                return
            if line == "$H":
                self.alarm = False
                self.mpos = [-1.0, -1.0, -1.0]
                self._emit("ok\r\n")
                return
            if line == "$I":
                self._emit("[VER:1.1f.20170801:]\r\n[OPT:V,15,128]\r\nok\r\n")
                return
            if line == "$G":
                self._emit("[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]\r\nok\r\n")
                return
            m = re.match(r"^\$(\d+)=(.*)$", line)
            if m:
                self.settings[m.group(1)] = m.group(2)
                self._emit("ok\r\n")
                return
            if self.alarm and not line.startswith("$"):
                self._emit("error:9\r\n")
                return
            if line.startswith("$J="):
                self._jog(line[3:])
                return
            if line.startswith("$"):
                self._emit("error:3\r\n")
                return
            words = _WORD.findall(line)
            if not words or len("".join(a + b for a, b in words)) != len(line):
                self._emit("error:1\r\n" if not words else "error:2\r\n")
                return
            vals = {}
            gs, ms = [], []
            for a, b in words:
                if a == "G":
                    gs.append(float(b))
                elif a == "M":
                    ms.append(int(float(b)))
                else:
                    vals[a] = float(b)
            if any(g not in (0, 1, 2, 3, 4, 10, 17, 20, 21, 28, 38.2, 53, 54, 80, 90, 91, 91.1, 92, 94) for g in gs) or \
                    any(mm not in (0, 1, 2, 3, 4, 5, 8, 9, 30) for mm in ms):
                self._emit("error:20\r\n")
                return
            if 90 in gs:
                self.modal_abs = True
            if 91 in gs:
                self.modal_abs = False
            if "F" in vals:
                self.modal_feed = vals["F"]
            if "S" in vals:
                self.spindle = vals["S"] * 10
            if 3 in ms or 4 in ms:
                self.spindle_on = True
            if 5 in ms or 2 in ms or 30 in ms:
                self.spindle_on = False
            if 10 in gs and vals.get("L") == 20:
                pos = self._planned_end()
                for i, ax in enumerate("XYZ"):
                    if ax in vals:
                        self.wco[i] = pos[i] - vals[ax]
                self._emit("ok\r\n")
                return
            if 38.2 in gs:
                self.planner.append({"probe": True, "target": self._target(vals), "feed": self.modal_feed})
                self._emit("ok\r\n")
                return
            if 4 in gs:
                self.planner.append({"dwell": vals.get("P", 0)})
                self._emit("ok\r\n")
                return
            if any(a in vals for a in "XYZ"):
                rapid = 0 in gs or (not gs and getattr(self, "_last_motion", 1) == 0)
                if any(g in (0, 1, 2, 3) for g in gs):
                    self._last_motion = 0 if 0 in gs else 1
                feed = float(self.settings["110"]) if rapid else self.modal_feed
                self.planner.append({"target": self._target(vals, machine=53 in gs), "feed": feed})
            self._emit("ok\r\n")

    def _planned_end(self):
        for blk in reversed(self.planner):
            if "target" in blk:
                return list(blk["target"])
        return list(self.mpos)

    def _target(self, vals, machine=False):
        start = self._planned_end()
        t = list(start)
        for i, ax in enumerate("XYZ"):
            if ax in vals:
                if machine:
                    t[i] = vals[ax]
                elif self.modal_abs:
                    t[i] = vals[ax] + self.wco[i]
                else:
                    t[i] = start[i] + vals[ax]
        return t

    def _jog(self, body):
        vals = {a: float(b) for a, b in _WORD.findall(body) if a in "XYZF"}
        rel = "G91" in body
        start = self._planned_end()
        t = list(start)
        for i, ax in enumerate("XYZ"):
            if ax in vals:
                t[i] = start[i] + vals[ax] if rel else vals[ax] + self.wco[i]
        self.in_jog = True
        self.planner.append({"target": t, "feed": vals.get("F", 500), "jog": True})
        self._emit("ok\r\n")

    def _exec(self):
        while self.open:
            with self.lock:
                blk = self.planner[0] if self.planner and not self.hold else None
            if blk is None:
                time.sleep(0.01)
                continue
            if "dwell" in blk:
                time.sleep(blk["dwell"] / SPEEDUP)
                with self.lock:
                    if self.planner and self.planner[0] is blk:
                        self.planner.popleft()
                continue
            start = list(self.mpos)
            tgt = blk["target"]
            dist = math.dist(start, tgt)
            feed = max(1.0, blk["feed"] * (self.ov[0] / 100.0 if not blk.get("jog") else 1))
            dur = dist / feed * 60.0 / SPEEDUP
            t0 = time.time()
            done = True
            while True:
                with self.lock:
                    if not self.planner or self.planner[0] is not blk:
                        done = False
                        break
                    if self.hold:
                        t0 += 0.01
                    k = 1.0 if dur <= 0 else min(1.0, (time.time() - t0) / dur)
                    self.mpos = [s + (e - s) * k for s, e in zip(start, tgt)]
                    self.feed = blk["feed"]
                    if blk.get("probe") and self.mpos[2] <= -30.0:
                        self.planner.popleft()
                        w = self.mpos
                        self._emit(f"[PRB:{w[0]:.3f},{w[1]:.3f},{w[2]:.3f}:1]\r\n")
                        done = False
                        break
                if k >= 1.0:
                    break
                time.sleep(0.01)
            with self.lock:
                if done and self.planner and self.planner[0] is blk:
                    self.planner.popleft()
                    if blk.get("probe"):
                        self.alarm = True
                        self._emit("ALARM:5\r\n")
                if not self.planner:
                    self.in_jog = False
