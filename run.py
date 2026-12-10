#!/usr/bin/env python3
"""Startet das CNC-Dashboard-MK1 (Standard: Port 8096, im ganzen Netzwerk erreichbar)."""

import argparse
import os

from cnc_dashboard.app import app, start_background
from cnc_dashboard import updater

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="CNC-Dashboard-MK1")
    ap.add_argument("--host", default=os.environ.get("CNC_HOST", "0.0.0.0"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("CNC_PORT", "8096")))
    a = ap.parse_args()
    print(f"CNC-Dashboard-MK1 v{updater.current_version()} – http://{a.host}:{a.port}")
    start_background()
    app.run(host=a.host, port=a.port, threaded=True, debug=False, use_reloader=False)
