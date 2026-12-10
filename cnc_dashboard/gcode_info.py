"""G-Code-Auswertung: Verfahrbereich (Rahmen) und geschätzte Laufzeit."""

import math
import re

_W = re.compile(r"([A-Z])([-+]?\d*\.?\d+)")


def analyze(text, rapid=1000.0):
    pos = [0.0, 0.0, 0.0]
    absolute = True
    inch = False
    motion = 0
    feed = 300.0
    bb = [math.inf, math.inf, math.inf, -math.inf, -math.inf, -math.inf]
    cut_bb = [math.inf, math.inf, -math.inf, -math.inf]
    seconds = 0.0
    lines = 0
    rpm = 0.0
    for raw in text.splitlines():
        line = re.sub(r"\(.*?\)", "", raw).split(";", 1)[0].upper().replace(" ", "")
        if not line or line.startswith("$") or line == "%":
            continue
        lines += 1
        words = _W.findall(line)
        vals = {}
        for a, b in words:
            v = float(b)
            if a == "G":
                g = v
                if g in (0, 1, 2, 3):
                    motion = int(g)
                elif g == 90:
                    absolute = True
                elif g == 91:
                    absolute = False
                elif g == 20:
                    inch = True
                elif g == 21:
                    inch = False
                elif g == 4:
                    vals["dwell"] = True
            elif a == "M":
                pass
            else:
                vals[a] = v
        k = 25.4 if inch else 1.0
        if "F" in vals:
            feed = vals["F"] * k
        if "S" in vals:
            rpm = vals["S"]
        if vals.get("dwell") and "P" in vals:
            seconds += vals["P"]
            continue
        if not any(a in vals for a in "XYZ"):
            continue
        new = list(pos)
        for i, ax in enumerate("XYZ"):
            if ax in vals:
                new[i] = vals[ax] * k if absolute else pos[i] + vals[ax] * k
        d = math.dist(pos, new)
        if motion in (2, 3) and ("I" in vals or "J" in vals):
            r = math.hypot(vals.get("I", 0) * k, vals.get("J", 0) * k)
            d = max(d, r * 1.2)  # grobe Bogenlänge
        seconds += d / max(1.0, rapid if motion == 0 else feed) * 60.0
        for i in range(3):
            bb[i] = min(bb[i], new[i])
            bb[i + 3] = max(bb[i + 3], new[i])
        if motion != 0:
            cut_bb = [min(cut_bb[0], new[0], pos[0]), min(cut_bb[1], new[1], pos[1]),
                      max(cut_bb[2], new[0], pos[0]), max(cut_bb[3], new[1], pos[1])]
        pos = new
    if bb[0] == math.inf:
        bb = None
    else:
        bb = [round(v, 3) for v in bb]
    if cut_bb[0] == math.inf:
        cut_bb = None
    else:
        cut_bb = [round(v, 3) for v in cut_bb]
    return {"bbox": bb, "cut_bbox": cut_bb, "seconds": round(seconds * 1.15, 1), "lines": lines, "s": rpm}
