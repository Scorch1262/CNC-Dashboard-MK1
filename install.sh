#!/usr/bin/env bash
# CNC-Dashboard-MK1 – Installation auf einem frischen Raspberry Pi OS (Bookworm/Trixie, 32/64 Bit)
#
#   git clone https://github.com/Scorch1262/CNC-Dashboard-MK1.git
#   cd CNC-Dashboard-MK1
#   sudo ./install.sh            # installieren / aktualisieren
#   sudo ./install.sh --uninstall
set -euo pipefail

SERVICE=cnc-dashboard
PORT=${CNC_PORT:-8096}
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_USER="${SUDO_USER:-$(logname 2>/dev/null || echo pi)}"

if [[ $EUID -ne 0 ]]; then
  echo "Bitte mit sudo starten: sudo ./install.sh"; exit 1
fi

if [[ "${1:-}" == "--uninstall" ]]; then
  systemctl disable --now "$SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/$SERVICE.service"
  systemctl daemon-reload
  echo "Dienst entfernt. Der Ordner $DIR (inkl. data/) bleibt erhalten."
  exit 0
fi

echo "==> Pakete installieren"
apt-get update -qq
apt-get install -y -qq python3 python3-flask python3-serial git curl >/dev/null

echo "==> Störende Dienste für USB-Seriell (CH340) entfernen"
# brltty belegt CH340-Adapter (die 3018-PROVer nutzt einen CH340) – dann fehlt /dev/ttyUSB0
if dpkg -s brltty >/dev/null 2>&1; then apt-get remove -y -qq brltty >/dev/null || true; fi
systemctl disable --now ModemManager 2>/dev/null || true

echo "==> Benutzer $RUN_USER für die serielle Schnittstelle freischalten"
usermod -a -G dialout "$RUN_USER"
mkdir -p "$DIR/data/jobs"
chown -R "$RUN_USER":"$RUN_USER" "$DIR"
chmod +x "$DIR/run.py" "$DIR/install.sh"

echo "==> Autostart einrichten (systemd: $SERVICE)"
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=CNC-Dashboard-MK1 (Genmitsu 3018-PROVer)
After=network-online.target
Wants=network-online.target

[Service]
User=$RUN_USER
Group=dialout
WorkingDirectory=$DIR
Environment=PYTHONUNBUFFERED=1
Environment=CNC_PORT=$PORT
ExecStart=/usr/bin/python3 $DIR/run.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now "$SERVICE" >/dev/null
systemctl restart "$SERVICE"

sleep 2
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo
echo "============================================================"
echo " CNC-Dashboard-MK1 v$(cat "$DIR/VERSION") läuft"
echo " Im Browser öffnen:  http://${IP:-<IP-des-Pi>}:$PORT"
echo "                     http://$(hostname).local:$PORT"
echo " Status / Log:       systemctl status $SERVICE"
echo "                     journalctl -u $SERVICE -f"
if ! ls /dev/ttyUSB* /dev/ttyACM* >/dev/null 2>&1; then
  echo " Hinweis: Noch keine Fräse gefunden – USB-Kabel einstecken und Fräse einschalten."
fi
echo "============================================================"
