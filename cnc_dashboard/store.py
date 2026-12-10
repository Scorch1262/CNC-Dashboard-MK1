"""Speicher für Einstellungen, Material- und Werkzeugprofile sowie G-Code-Jobs.

Mitgelieferte Profile liegen in cnc_dashboard/defaults/ (werden bei Updates erneuert),
eigene Profile, Einstellungen und Jobs in data/ (bleiben bei Updates erhalten).
"""

import json
import os
import re
import threading
import time
import uuid

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("CNC_DATA_DIR", os.path.join(BASE, "data"))
JOBS = os.path.join(DATA, "jobs")

DEFAULT_SETTINGS = {
    "port": "",                 # leer = automatisch (erster /dev/ttyUSB*)
    "baud": 115200,
    "auto_connect": True,
    "work_x": 300.0, "work_y": 180.0, "work_z": 45.0,  # Arbeitsbereich 3018-PROVer
    "max_rpm": 10000,           # 775er-Spindel bei S-Maximum
    "s_max": 1000,              # GRBL $30
    "max_feed_xy": 1000.0,      # GRBL $110/$111
    "max_feed_z": 500.0,        # GRBL $112
    "safe_z": 5.0,              # sichere Höhe über Werkstück-Null
    "jog_feed": 1000.0,
    "jog_feed_z": 400.0,
    "probe_thickness": 20.0,    # Dicke der Tasterplatte (Kit: ca. 20 mm – bitte nachmessen)
    "probe_feed": 60.0,
    "probe_distance": 30.0,
    "probe_retract": 5.0,
    "spindle_delay": 3.0,       # Sekunden Hochlaufzeit nach M3
    "pause_on_error": True,
    "confirm_start": True,
    "update_repo": "Scorch1262/CNC-Dashboard-MK1",
    "update_branch": "main",
}

_lock = threading.RLock()


def _ensure():
    os.makedirs(DATA, exist_ok=True)
    os.makedirs(JOBS, exist_ok=True)


def _read(path, fallback):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return fallback


def _write(path, obj):
    _ensure()
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


# ------------------------------------------------------------------ Einstellungen
def get_settings():
    with _lock:
        s = dict(DEFAULT_SETTINGS)
        s.update(_read(os.path.join(DATA, "settings.json"), {}))
        return s


def save_settings(new):
    with _lock:
        cur = get_settings()
        for k, v in new.items():
            if k not in DEFAULT_SETTINGS:
                continue
            d = DEFAULT_SETTINGS[k]
            try:
                if isinstance(d, bool):
                    v = bool(v)
                elif isinstance(d, int):
                    v = int(float(v))
                elif isinstance(d, float):
                    v = float(v)
                else:
                    v = str(v)
            except (TypeError, ValueError):
                raise ValueError(f"Ungültiger Wert für {k}")
            cur[k] = v
        _write(os.path.join(DATA, "settings.json"), cur)
        return cur


# ------------------------------------------------------------------------ Profile
class ProfileStore:
    """Mitgelieferte (schreibgeschützte) plus eigene Profile."""

    def __init__(self, kind, required):
        self.kind = kind
        self.required = required
        self.default_path = os.path.join(PKG, "defaults", f"{kind}.json")
        self.user_path = os.path.join(DATA, f"{kind}.json")

    def defaults(self):
        items = _read(self.default_path, [])
        for it in items:
            it["builtin"] = True
        return items

    def user(self):
        items = _read(self.user_path, [])
        for it in items:
            it["builtin"] = False
        return items

    def all(self):
        return self.defaults() + self.user()

    def get(self, pid):
        for it in self.all():
            if it["id"] == pid:
                return it
        return None

    def _validate(self, item):
        out = {}
        for key, typ in self.required.items():
            if key not in item:
                raise ValueError(f"Feld fehlt: {key}")
            try:
                out[key] = typ(item[key])
            except (TypeError, ValueError):
                raise ValueError(f"Ungültiger Wert für {key}")
        for key in ("note", "category", "type"):
            if key in item and key not in out:
                out[key] = str(item[key])[:500]
        if not str(out.get("name", "")).strip():
            raise ValueError("Name fehlt")
        return out

    def save(self, item, pid=None):
        with _lock:
            data = self.validate_and_merge(item)
            users = _read(self.user_path, [])
            if pid:
                if any(d["id"] == pid for d in self.defaults()):
                    raise ValueError("Mitgelieferte Profile sind schreibgeschützt – bitte kopieren")
                for i, u in enumerate(users):
                    if u["id"] == pid:
                        data["id"] = pid
                        users[i] = data
                        break
                else:
                    raise KeyError(pid)
            else:
                data["id"] = "u-" + uuid.uuid4().hex[:10]
                users.append(data)
            _write(self.user_path, users)
            data["builtin"] = False
            return data

    def validate_and_merge(self, item):
        data = self._validate(item)
        data["updated"] = int(time.time())
        return data

    def delete(self, pid):
        with _lock:
            users = _read(self.user_path, [])
            new = [u for u in users if u["id"] != pid]
            if len(new) == len(users):
                raise KeyError(pid)
            _write(self.user_path, new)


MATERIAL_FIELDS = {
    "name": str, "category": str, "rpm": float, "chipload": float, "doc_factor": float, "doc_max": float,
    "stepover": float, "finish_stepover": float, "plunge_factor": float, "feed_max": float,
    "allowance": float, "feed_engrave": float, "doc_engrave": float,
}
TOOL_FIELDS = {
    "name": str, "type": str, "diameter": float, "flutes": int, "cut_length": float,
    "angle": float, "tip": float,
}

materials = ProfileStore("materials", MATERIAL_FIELDS)
tools = ProfileStore("tools", TOOL_FIELDS)


# --------------------------------------------------------------------------- Jobs
_SAFE = re.compile(r"[^A-Za-z0-9ÄÖÜäöüß ._\-]")


def safe_name(name):
    name = os.path.basename(str(name or "")).strip()
    name = _SAFE.sub("_", name)[:120]
    if not name:
        name = time.strftime("job-%Y%m%d-%H%M%S")
    if not re.search(r"\.(nc|gcode|ngc|tap|gc|txt)$", name, re.I):
        name += ".nc"
    return name


def list_jobs():
    _ensure()
    out = []
    for fn in os.listdir(JOBS):
        p = os.path.join(JOBS, fn)
        if os.path.isfile(p) and not fn.endswith(".json"):
            meta = _read(p + ".json", {})
            st = os.stat(p)
            out.append({"name": fn, "size": st.st_size, "mtime": st.st_mtime, **meta})
    out.sort(key=lambda j: j["mtime"], reverse=True)
    return out


def job_path(name):
    p = os.path.join(JOBS, os.path.basename(name))
    if not os.path.isfile(p):
        raise KeyError(name)
    return p


def save_job(name, text, meta=None):
    _ensure()
    name = safe_name(name)
    with open(os.path.join(JOBS, name), "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    if meta:
        _write(os.path.join(JOBS, name + ".json"), meta)
    return name


def delete_job(name):
    p = job_path(name)
    os.remove(p)
    if os.path.exists(p + ".json"):
        os.remove(p + ".json")
