"""Software-Update direkt aus dem GitHub-Repo (über die Weboberfläche).

Ablauf: Version im Repo prüfen (VERSION-Datei) → Sicherung der laufenden Version nach data/backup/
→ neue Version per git pull (bei git-Installation) oder als ZIP laden → prüfen (Syntax, JSON)
→ Dateien ersetzen (data/ bleibt unangetastet) → Programm neu starten (systemd startet es wieder).
"""

import compileall
import io
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
import zipfile

from . import store

BASE = store.BASE
BACKUP = os.path.join(store.DATA, "backup")
KEEP_BACKUPS = 3

state = {"running": False, "log": [], "result": None, "latest": None, "changelog": "", "checked": 0}
_lock = threading.Lock()


def current_version():
    try:
        with open(os.path.join(BASE, "VERSION"), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return "0.0.0"


def _vt(v):
    out = []
    for p in str(v).strip().lstrip("v").split("."):
        try:
            out.append(int("".join(c for c in p if c.isdigit()) or 0))
        except ValueError:
            out.append(0)
    return tuple(out + [0] * (3 - len(out)))


def _get(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": "CNC-Dashboard-MK1"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def _say(msg):
    state["log"].append(time.strftime("%H:%M:%S ") + msg)
    state["log"] = state["log"][-200:]


def check():
    s = store.get_settings()
    repo, branch = s["update_repo"].strip("/"), s["update_branch"]
    try:
        latest = _get(f"https://raw.githubusercontent.com/{repo}/{branch}/VERSION").decode().strip()
    except Exception as e:
        raise RuntimeError(f"Repo {repo} ({branch}) nicht erreichbar: {e}")
    try:
        log = _get(f"https://raw.githubusercontent.com/{repo}/{branch}/CHANGELOG.md").decode("utf-8", "replace")
    except Exception:
        log = ""
    state.update(latest=latest, changelog=log[:4000], checked=time.time())
    return {"current": current_version(), "latest": latest,
            "available": _vt(latest) > _vt(current_version()), "changelog": log[:4000]}


def list_backups():
    if not os.path.isdir(BACKUP):
        return []
    return sorted((f for f in os.listdir(BACKUP) if f.endswith(".zip")), reverse=True)


def _backup():
    os.makedirs(BACKUP, exist_ok=True)
    name = f"backup-v{current_version()}-{time.strftime('%Y%m%d-%H%M%S')}.zip"
    path = os.path.join(BACKUP, name)
    n = 1
    while os.path.exists(path):
        path = os.path.join(BACKUP, name.replace(".zip", f"-{n}.zip"))
        n += 1
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for root, dirs, files in os.walk(BASE):
            rel = os.path.relpath(root, BASE)
            if rel.split(os.sep)[0] in ("data", ".git", "__pycache__") or "__pycache__" in rel:
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if d not in ("data", ".git", "__pycache__")]
            for f in files:
                full = os.path.join(root, f)
                z.write(full, os.path.relpath(full, BASE))
    for old in list_backups()[KEEP_BACKUPS:]:
        os.remove(os.path.join(BACKUP, old))
    _say(f"Sicherung erstellt: {os.path.basename(path)}")
    return path


def _validate(root):
    for need in ("VERSION", "run.py", os.path.join("cnc_dashboard", "app.py")):
        if not os.path.exists(os.path.join(root, need)):
            raise RuntimeError(f"Update unvollständig: {need} fehlt")
    if not compileall.compile_dir(os.path.join(root, "cnc_dashboard"), quiet=1, force=True):
        raise RuntimeError("Update enthält Python-Syntaxfehler – abgebrochen")
    for fn in ("materials.json", "tools.json"):
        with open(os.path.join(root, "cnc_dashboard", "defaults", fn), encoding="utf-8") as f:
            json.load(f)
    shutil.rmtree(os.path.join(root, "cnc_dashboard", "__pycache__"), ignore_errors=True)


def _copy_tree(src):
    for root, dirs, files in os.walk(src):
        rel = os.path.relpath(root, src)
        if rel.split(os.sep)[0] in ("data", ".git"):
            dirs[:] = []
            continue
        dst = os.path.join(BASE, rel) if rel != "." else BASE
        os.makedirs(dst, exist_ok=True)
        for f in files:
            shutil.copy2(os.path.join(root, f), os.path.join(dst, f))


def _restart():
    _say("Programm startet neu …")
    time.sleep(1.5)
    os._exit(3)  # systemd (Restart=always) startet das Programm neu


def _install_worker(local_zip=None):
    try:
        s = store.get_settings()
        repo, branch = s["update_repo"].strip("/"), s["update_branch"]
        _backup()
        if local_zip is None and os.path.isdir(os.path.join(BASE, ".git")) and shutil.which("git"):
            _say("git-Installation erkannt – git pull …")
            r = subprocess.run(["git", "-C", BASE, "pull", "--ff-only", "origin", branch],
                               capture_output=True, text=True, timeout=180)
            _say((r.stdout + r.stderr).strip()[-1500:] or "(keine Ausgabe)")
            if r.returncode != 0:
                raise RuntimeError("git pull fehlgeschlagen (lokale Änderungen?)")
            _validate(BASE)
        else:
            if local_zip is None:
                _say(f"Lade {repo} ({branch}) …")
                try:
                    data = _get(f"https://codeload.github.com/{repo}/zip/refs/heads/{branch}", timeout=120)
                except Exception:
                    data = _get(f"https://github.com/{repo}/archive/refs/heads/{branch}.zip", timeout=120)
            else:
                data = local_zip
            _say(f"{len(data) // 1024} KB geladen, entpacke …")
            with tempfile.TemporaryDirectory() as tmp:
                with zipfile.ZipFile(io.BytesIO(data)) as z:
                    z.extractall(tmp)
                entries = [os.path.join(tmp, e) for e in os.listdir(tmp)]
                root = entries[0] if len(entries) == 1 and os.path.isdir(entries[0]) else tmp
                _validate(root)
                with open(os.path.join(root, "VERSION"), encoding="utf-8") as f:
                    _say(f"Neue Version {f.read().strip()} geprüft, installiere …")
                _copy_tree(root)
        state["result"] = "ok"
        _say(f"Installiert: v{current_version()}")
        threading.Thread(target=_restart, daemon=True).start()
    except Exception as e:
        state["result"] = "error"
        _say(f"FEHLER: {e}")
    finally:
        state["running"] = False


def install(local_zip=None):
    with _lock:
        if state["running"]:
            raise RuntimeError("Update läuft bereits")
        state.update(running=True, log=[], result=None)
    threading.Thread(target=_install_worker, args=(local_zip,), daemon=True).start()


def rollback(name):
    path = os.path.join(BACKUP, os.path.basename(name))
    if not os.path.isfile(path):
        raise KeyError(name)
    with _lock:
        if state["running"]:
            raise RuntimeError("Update läuft bereits")
        state.update(running=True, log=[], result=None)
    try:
        _say(f"Stelle {name} wieder her …")
        with zipfile.ZipFile(path) as z:
            z.extractall(BASE)
        state["result"] = "ok"
        _say(f"Wiederhergestellt: v{current_version()}")
        threading.Thread(target=_restart, daemon=True).start()
    except Exception as e:
        state["result"] = "error"
        _say(f"FEHLER: {e}")
    finally:
        state["running"] = False
