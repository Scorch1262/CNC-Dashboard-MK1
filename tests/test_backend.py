"""Tests mit dem eingebauten GRBL-Simulator (keine Fräse nötig): python -m pytest -q tests"""

import io
import os
import sys
import tempfile
import time
import zipfile

os.environ["CNC_DATA_DIR"] = tempfile.mkdtemp(prefix="cnc-test-")
os.environ["CNC_SIM_SPEEDUP"] = "200"
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from cnc_dashboard import gcode_info, store, updater  # noqa: E402
from cnc_dashboard.app import app, grbl  # noqa: E402
from cnc_dashboard.grbl import clean_line  # noqa: E402

GCODE = "\n".join(["(Test)", "G21 G90", "M3 S500", "G0 Z5"] +
                  [f"G1 X{i % 20} Y{(i * 3) % 15} Z-0.5 F2000" for i in range(300)] + ["M5", "G0 X0 Y0"])


def wait(cond, timeout=20.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if cond():
            return True
        time.sleep(0.05)
    return False


def client():
    return app.test_client()


def test_clean_line():
    assert clean_line("g1 x1 (kommentar) y2 ; rest") == "G1X1Y2"
    assert clean_line("T1 M6") == ""
    assert clean_line("M06 G0 X1") == "G0X1"
    assert clean_line("%") == ""
    assert clean_line("$H") == "$H"


def test_gcode_info():
    info = gcode_info.analyze("G21 G90\nG0 X10 Y10\nG1 X20 Y30 F600\nG1 X20 Y10\n")
    assert info["cut_bbox"] == [10.0, 10.0, 20.0, 30.0]
    assert info["seconds"] > 0


def test_connect_stream_pause_stop():
    c = client()
    assert c.post("/api/connect", json={"port": "SIMULATOR"}).get_json()["ok"]
    assert wait(lambda: grbl.status()["state"] == "Idle")
    name = c.post("/api/jobs", json={"name": "test.nc", "gcode": GCODE}).get_json()["name"]
    assert name == "test.nc"
    info = c.post("/api/job/load", json={"name": name}).get_json()["info"]
    assert info["lines"] > 300
    assert c.post("/api/job/start", json={}).get_json()["ok"]
    assert wait(lambda: grbl.status()["job"]["acked"] > 20)
    c.post("/api/job/pause", json={})
    assert grbl.status()["job"]["state"] == "paused"
    time.sleep(0.3)
    c.post("/api/job/resume", json={})
    assert wait(lambda: grbl.status()["job"]["state"] == "done", 60)
    j = grbl.status()["job"]
    assert j["acked"] == j["total"] and j["error_count"] == 0
    assert grbl.buffered == 0
    # zweiter Lauf, dann stoppen
    c.post("/api/job/start", json={})
    assert wait(lambda: grbl.status()["job"]["acked"] > 10)
    c.post("/api/job/stop", json={})
    assert grbl.status()["job"]["state"] == "stopped"
    assert wait(lambda: grbl.status()["state"] == "Idle")


def test_error_pauses_job():
    c = client()
    if not grbl.connected:
        c.post("/api/connect", json={"port": "SIMULATOR"})
        wait(lambda: grbl.status()["state"] == "Idle")
    bad = "G0 Z5\nG1 X1 F500\nG99 X2\nG1 X3\n"
    c.post("/api/jobs", json={"name": "bad.nc", "gcode": bad})
    c.post("/api/job/load", json={"name": "bad.nc"})
    c.post("/api/job/start", json={})
    assert wait(lambda: grbl.status()["job"]["state"] == "paused")
    assert grbl.status()["job"]["errors"][0]["line"] == 3
    c.post("/api/job/stop", json={})


def test_actions_and_jog():
    c = client()
    if not grbl.connected:
        c.post("/api/connect", json={"port": "SIMULATOR"})
    assert wait(lambda: grbl.status()["state"] == "Idle")
    time.sleep(0.6)  # frischen Statusbericht abwarten
    x0 = grbl.status()["mpos"][0]
    assert c.post("/api/jog", json={"x": 5, "y": 2}).get_json()["ok"]
    assert wait(lambda: abs(grbl.status()["mpos"][0] - x0 - 5) < 0.01), (x0, grbl.status(), [l["m"] for l in grbl.get_log()][-8:])
    assert c.post("/api/action", json={"name": "zero_all"}).get_json()["ok"]
    assert wait(lambda: abs(grbl.status()["wpos"][0]) < 0.01 and abs(grbl.status()["wco"][0] - x0 - 5) < 0.01)
    assert c.post("/api/action", json={"name": "probe_z", "thickness": 20}).get_json()["ok"]
    assert wait(lambda: grbl.status()["probe"] is not None)
    assert wait(lambda: abs(grbl.status()["wpos"][2] - 25) < 0.05, 10)
    r = c.get("/api/grbl/settings").get_json()
    assert r["130"] == "300.000"
    assert c.post("/api/action", json={"name": "nonsense"}).status_code == 400


def test_profiles():
    c = client()
    mats = c.get("/api/materials").get_json()
    tools = c.get("/api/tools").get_json()
    assert len(mats) >= 20 and len(tools) >= 8
    for m in mats:
        assert 0 < m["rpm"] <= 10000 and 0 < m["chipload"] < 0.2 and 0 < m["doc_max"] <= 6
    new = dict(mats[0], name="Mein Holz")
    new.pop("id")
    item = c.post("/api/materials", json=new).get_json()["item"]
    assert item["id"].startswith("u-") and not item["builtin"]
    upd = dict(item, rpm=8000)
    assert c.put(f"/api/materials/{item['id']}", json=upd).get_json()["item"]["rpm"] == 8000
    assert c.put(f"/api/materials/{mats[0]['id']}", json=upd).status_code == 400  # mitgeliefert
    assert c.delete(f"/api/materials/{item['id']}").get_json()["ok"]
    assert c.post("/api/tools", json={"name": "x"}).status_code == 400


def test_settings_and_jobs():
    c = client()
    s = c.post("/api/settings", json={"safe_z": "7.5", "unknown": 1}).get_json()["settings"]
    assert s["safe_z"] == 7.5 and "unknown" not in s
    assert c.post("/api/jobs", json={"name": "../../böse.nc", "gcode": "G0 X1"}).get_json()["name"] == "böse.nc"
    data = {"file": (io.BytesIO(b"G0 X1\n"), "upload.gcode")}
    assert c.post("/api/jobs", data=data, content_type="multipart/form-data").get_json()["name"] == "upload.gcode"
    names = [j["name"] for j in c.get("/api/jobs").get_json()]
    assert "upload.gcode" in names
    assert c.delete("/api/jobs/upload.gcode").get_json()["ok"]


def _zip_of_repo(mutate=None):
    buf = io.BytesIO()
    base = store.BASE
    with zipfile.ZipFile(buf, "w") as z:
        for root, dirs, files in os.walk(base):
            dirs[:] = [d for d in dirs if d not in (".git", "data", "__pycache__", "tests")]
            for f in files:
                full = os.path.join(root, f)
                rel = os.path.relpath(full, base)
                data = open(full, "rb").read()
                if rel == "VERSION":
                    data = b"9.9.9\n"
                if mutate and rel == mutate[0]:
                    data = mutate[1]
                z.writestr("CNC-Dashboard-MK1-main/" + rel, data)
    return buf.getvalue()


def test_update_validation(monkeypatch, tmp_path):
    # in eine Kopie installieren, damit das Repo selbst unverändert bleibt
    import shutil
    target = tmp_path / "inst"
    shutil.copytree(store.BASE, target, ignore=shutil.ignore_patterns(".git", "data", "__pycache__"))
    monkeypatch.setattr(updater, "BASE", str(target))
    monkeypatch.setattr(updater, "BACKUP", str(tmp_path / "backup"))
    monkeypatch.setattr(updater, "_restart", lambda: None)
    bad = _zip_of_repo(("cnc_dashboard/grbl.py", b"def kaputt(:\n"))
    updater.install(bad)
    assert wait(lambda: not updater.state["running"])
    assert updater.state["result"] == "error"
    assert (target / "VERSION").read_text().strip() != "9.9.9"
    updater.install(_zip_of_repo())
    assert wait(lambda: not updater.state["running"])
    assert updater.state["result"] == "ok", updater.state["log"]
    assert (target / "VERSION").read_text().strip() == "9.9.9"
    assert len(updater.list_backups()) >= 1


def test_disconnect():
    c = client()
    assert c.post("/api/disconnect", json={}).get_json()["ok"]
    assert not grbl.status()["connected"]
    assert c.post("/api/jog", json={"x": 1}).status_code == 400
