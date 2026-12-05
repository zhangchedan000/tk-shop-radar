#!/bin/bash
set -euo pipefail

DISPLAY_NUM=99
VNC_PORT=5900
WS_PORT=6080
HEARTBEAT=10
NOVNC_WEB=/usr/share/novnc

# Idempotent canonical launcher: repeated runs keep healthy processes untouched.
if ! pgrep -f "^Xvfb :${DISPLAY_NUM} " >/dev/null; then
  Xvfb :${DISPLAY_NUM} -screen 0 1280x800x24 -nolisten tcp &
  sleep 2
fi

if ! pgrep -f '^openbox .*--sm-disable' >/dev/null; then
  DISPLAY=:${DISPLAY_NUM} openbox --sm-disable >/tmp/openbox.log 2>&1 &
  sleep 1
fi

if ! pgrep -f "^x11vnc -display :${DISPLAY_NUM} .*rfbport ${VNC_PORT}" >/dev/null; then
  x11vnc -display :${DISPLAY_NUM} -rfbport ${VNC_PORT} -forever -shared -bg -quiet -nopw -o /tmp/x11vnc.log
  sleep 1
fi

WS_PATTERN="websockify --web ${NOVNC_WEB} --heartbeat=${HEARTBEAT} ${WS_PORT} localhost:${VNC_PORT}"
if ! pgrep -f "${WS_PATTERN}" >/dev/null; then
  pkill -f "websockify .*${WS_PORT}" 2>/dev/null || true
  websockify --web "${NOVNC_WEB}" --heartbeat="${HEARTBEAT}" "${WS_PORT}" "localhost:${VNC_PORT}" --daemon
fi

echo "noVNC desktop stack ready"
