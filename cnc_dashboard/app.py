"""CNC-Dashboard-MK1 – Weboberfläche für die SainSmart Genmitsu 3018-PROVer."""

import mimetypes
import os
import threading
import time

from flask import Flask, jsonify, render_template, request, send_file

from . import gcode_info, store, updater
from .grbl import GrblController, list_ports

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".js")

app = Flask(__name__, static_folder="static", template_folder="templates")
app.config["MAX_CONTENT_LENGTH"] = 200 * 1024 * 1024
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0

grbl = GrblController(settings_provider=store.get_settings)
runtime = {"user_disconnected": False, "job_info": None, "job_text": ""}


def ok(**kw):
    return jsonify({"ok": True, **kw})


@app.errorhandler(RuntimeError)
@app.errorhandler(ValueError)
def _err(e):
    return jsonify({"ok": False, "error": str(e)}), 400


@app.errorhandler(KeyError)
def _nf(e):
    return jsonify({"ok": False, "error": f"Nicht gefunden: {e}"}), 404


@app.errorhandler(413)
def _big(e):
    return jsonify({"ok": False, "error": "Datei zu groß (max. 200 MB)"}), 413


def body():
    return request.get_json(silent=True) or {}


# --------------------------------------------------------------------- Seiten
@app.route("/")
def index():
    return render_template("index.html", version=updater.current_version())


@app.route("/favicon.ico")
def favicon():
    return send_file(os.path.join(app.static_folder, "favicon.svg"), mimetype="image/svg+xml")


# ------------------------------------------------------------- Status/Verbindung
@app.get("/api/status")
def api_status():
    st = grbl.status()
    st["job_info"] = runtime["job_info"]
    return jsonify(st)


@app.get("/api/log")
def api_log():
    return jsonify(grbl.get_log(int(request.args.get("since", 0))))


@app.get("/api/ports")
def api_ports():
    return jsonify(list_ports() + ["SIMULATOR"])


@app.post("/api/connect")
def api_connect():
    b = body()
    s = store.get_settings()
    port = b.get("port") or s["port"] or (list_ports() or [None])[0]
    if not port:
        raise RuntimeError("Kein serieller Port gefunden – ist die Fräse per USB angeschlossen und eingeschaltet?")
    runtime["user_disconnected"] = False
    grbl.connect(port, int(b.get("baud") or s["baud"]))
    return ok(port=port)


@app.post("/api/disconnect")
def api_disconnect():
    runtime["user_disconnected"] = True
    grbl.disconnect()
    return ok()


# ------------------------------------------------------------------ Befehle
@app.post("/api/command")
def api_command():
    line = str(body().get("line", "")).strip()
    if not line:
        raise ValueError("Leerer Befehl")
    if line in ("!", "~", "?"):
        grbl.realtime(line.encode())
    else:
        grbl.send(line)
    return ok()


REALTIME = {
    "hold": b"!", "resume": b"~", "reset": b"\x18", "jog_cancel": b"\x85",
    "feed_100": b"\x90", "feed_plus": b"\x91", "feed_minus": b"\x92",
    "rapid_100": b"\x95", "rapid_50": b"\x96", "rapid_25": b"\x97",
    "spindle_100": b"\x99", "spindle_plus": b"\x9a", "spindle_minus": b"\x9b",
}


@app.post("/api/realtime")
def api_realtime():
    cmd = body().get("cmd")
    if cmd not in REALTIME:
        raise ValueError("Unbekannter Echtzeitbefehl")
    if cmd == "reset":
        grbl.soft_reset()
    else:
        grbl.realtime(REALTIME[cmd])
    return ok()


@app.post("/api/jog")
def api_jog():
    b = body()
    s = store.get_settings()
    dz = float(b.get("z", 0) or 0)
    feed = float(b.get("feed") or (s["jog_feed_z"] if dz and not (b.get("x") or b.get("y")) else s["jog_feed"]))
    if dz:
        feed = min(feed, s["max_feed_z"])
    feed = min(feed, s["max_feed_xy"])
    mode = b.get("mode", "step")
    if mode == "start":
        grbl.jog_continuous(float(b.get("x", 0) or 0), float(b.get("y", 0) or 0), dz, feed)
    elif mode == "keep":
        grbl.jog_keepalive()
    elif mode == "stop":
        grbl.jog_cancel()
    else:
        grbl.jog(float(b.get("x", 0) or 0), float(b.get("y", 0) or 0), dz, feed)
    return ok()


def _s_value(rpm, s):
    rpm = max(0.0, min(float(rpm), s["max_rpm"]))
    return round(rpm / s["max_rpm"] * s["s_max"]) if s["max_rpm"] else 0


@app.post("/api/action")
def api_action():
    b = body()
    name = b.get("name")
    s = store.get_settings()
    st = grbl.status()
    if name == "home":
        grbl.send("$H")
    elif name == "unlock":
        grbl.send("$X")
    elif name == "reset":
        grbl.soft_reset()
    elif name in ("zero_all", "zero_xy", "zero_x", "zero_y", "zero_z"):
        axes = {"zero_all": "XYZ", "zero_xy": "XY", "zero_x": "X", "zero_y": "Y", "zero_z": "Z"}[name]
        grbl.send("G10L20P1" + "".join(f"{a}0" for a in axes))
    elif name == "goto_zero":
        if st["wpos"][2] < s["safe_z"]:
            grbl.send(f"G90G0Z{s['safe_z']:.3f}")
        grbl.send("G90G0X0Y0")
    elif name == "safe_z":
        grbl.send(f"G90G0Z{s['safe_z']:.3f}")
    elif name == "spindle_on":
        rpm = float(b.get("rpm") or s["max_rpm"])
        grbl.send(f"M3S{_s_value(rpm, s)}")
    elif name == "spindle_off":
        grbl.send("M5")
    elif name == "probe_z":
        th = float(b.get("thickness", s["probe_thickness"]))
        grbl.send_many([
            f"G91G38.2Z-{s['probe_distance']:.3f}F{s['probe_feed']:.0f}",
            f"G10L20P1Z{th:.3f}",
            f"G91G0Z{s['probe_retract']:.3f}",
            "G90",
        ])
    elif name == "frame":
        info = runtime["job_info"]
        bb = info and (info.get("cut_bbox") or (info["bbox"][:2] + info["bbox"][3:5] if info.get("bbox") else None))
        if not bb:
            raise RuntimeError("Kein Job mit Verfahrweg geladen")
        x0, y0, x1, y1 = bb
        f = s["jog_feed"]
        grbl.send_many([f"G90G0Z{s['safe_z']:.3f}", f"G0X{x0:.3f}Y{y0:.3f}", f"G1X{x1:.3f}F{f:.0f}",
                        f"G1Y{y1:.3f}", f"G1X{x0:.3f}", f"G1Y{y0:.3f}"])
    else:
        raise ValueError("Unbekannte Aktion")
    return ok()


@app.get("/api/grbl/settings")
def api_grbl_settings():
    return jsonify(grbl.read_settings())


@app.post("/api/grbl/settings")
def api_grbl_set():
    b = body()
    key = str(b.get("key", "")).lstrip("$")
    if not key.isdigit():
        raise ValueError("Ungültige Einstellung")
    val = str(b.get("value", "")).strip()
    float(val)
    grbl.send(f"${key}={val}", wait=True)
    return ok()


# ---------------------------------------------------------------------- Jobs
@app.get("/api/jobs")
def api_jobs():
    return jsonify(store.list_jobs())


@app.post("/api/jobs")
def api_job_upload():
    if request.files:
        f = next(iter(request.files.values()))
        text = f.read().decode("utf-8", "replace")
        name = store.save_job(f.filename, text)
    else:
        b = body()
        if not b.get("gcode"):
            raise ValueError("Kein G-Code übergeben")
        name = store.save_job(b.get("name"), b["gcode"], b.get("meta"))
    return ok(name=name)


@app.get("/api/jobs/<path:name>")
def api_job_get(name):
    return send_file(store.job_path(name), mimetype="text/plain", as_attachment=bool(request.args.get("dl")),
                     download_name=os.path.basename(name))


@app.delete("/api/jobs/<path:name>")
def api_job_delete(name):
    if grbl.job and grbl.job.name == name and grbl.busy():
        raise RuntimeError("Job läuft gerade")
    store.delete_job(name)
    return ok()


@app.post("/api/job/load")
def api_job_load():
    name = body().get("name")
    with open(store.job_path(name), encoding="utf-8", errors="replace") as f:
        text = f.read()
    grbl.load_job(name, text)
    s = store.get_settings()
    info = gcode_info.analyze(text, rapid=s["max_feed_xy"])
    info["name"] = name
    runtime["job_info"] = info
    runtime["job_text"] = text
    return ok(info=info)


@app.get("/api/job/gcode")
def api_job_gcode():
    return runtime["job_text"], 200, {"Content-Type": "text/plain; charset=utf-8"}


@app.post("/api/job/<cmd>")
def api_job_cmd(cmd):
    if cmd == "start":
        grbl.start_job()
    elif cmd == "pause":
        grbl.pause_job()
    elif cmd == "resume":
        grbl.resume_job()
    elif cmd == "stop":
        grbl.stop_job()
    else:
        raise ValueError("Unbekannter Job-Befehl")
    return ok()


# ------------------------------------------------------------------ Profile
def _profile_routes(kind, st):
    def list_():
        return jsonify(st.all())

    def create():
        return ok(item=st.save(body()))

    def update(pid):
        return ok(item=st.save(body(), pid))

    def delete(pid):
        st.delete(pid)
        return ok()

    app.add_url_rule(f"/api/{kind}", f"{kind}_list", list_, methods=["GET"])
    app.add_url_rule(f"/api/{kind}", f"{kind}_create", create, methods=["POST"])
    app.add_url_rule(f"/api/{kind}/<pid>", f"{kind}_update", update, methods=["PUT"])
    app.add_url_rule(f"/api/{kind}/<pid>", f"{kind}_delete", delete, methods=["DELETE"])


_profile_routes("materials", store.materials)
_profile_routes("tools", store.tools)


# ---------------------------------------------------------------- Einstellungen
@app.get("/api/settings")
def api_settings():
    return jsonify(store.get_settings())


@app.post("/api/settings")
def api_settings_save():
    return ok(settings=store.save_settings(body()))


# --------------------------------------------------------------------- System
@app.get("/api/system")
def api_system():
    return jsonify({"version": updater.current_version(), "update": {
        k: updater.state[k] for k in ("running", "log", "result", "latest", "checked")},
        "backups": updater.list_backups(), "git": os.path.isdir(os.path.join(store.BASE, ".git"))})


@app.post("/api/system/check")
def api_check():
    return ok(**updater.check())


@app.post("/api/system/update")
def api_update():
    if grbl.busy():
        raise RuntimeError("Während eines laufenden Jobs kein Update möglich")
    data = None
    if request.files:
        data = next(iter(request.files.values())).read()
    updater.install(data)
    return ok()


@app.post("/api/system/rollback")
def api_rollback():
    if grbl.busy():
        raise RuntimeError("Während eines laufenden Jobs nicht möglich")
    updater.rollback(body().get("name", ""))
    return ok()


# ------------------------------------------------------------- Autoverbindung
def _auto_connect_loop():
    while True:
        try:
            s = store.get_settings()
            if s["auto_connect"] and not grbl.connected and not runtime["user_disconnected"]:
                port = s["port"] or next((p for p in list_ports() if "USB" in p or "ACM" in p), None)
                if port and (port == "SIMULATOR" or os.path.exists(port)):
                    grbl.connect(port, s["baud"])
        except Exception as e:
            grbl._log("err", f"Automatisches Verbinden fehlgeschlagen: {e}")
        time.sleep(10)


def start_background():
    threading.Thread(target=_auto_connect_loop, daemon=True).start()
