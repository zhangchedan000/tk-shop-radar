#!/usr/bin/env bash
# TK Radar Chrome watchdog (every minute, tk-radar-chrome-watchdog.timer).
# Chrome healthy -> do nothing. CDP 9223 down for 2 checks -> relaunch Chrome right away (does NOT wait for crawls:
# a running crawl needs Chrome back). Proxy: the saved one if it still works (a NovProxy IP only while < 115 min old),
# otherwise the own US-tuic line (mihomo 127.0.0.1:7890).
set -u
# 配置（可在 /opt/tk-shop/config/tk-shop.env 里改）
TKSHOP_ROOT=${TKSHOP_ROOT:-/opt/tk-shop}
[ -f "$TKSHOP_ROOT/config/tk-shop.env" ] && { set -a; . "$TKSHOP_ROOT/config/tk-shop.env"; set +a; }
CHROME_BIN=${CHROME_BIN:-chromium-browser}
CHROME_PROFILE=${CHROME_PROFILE:-$CHROME_PROFILE}
PROXY_HTTP=${PROXY_HTTP:-http://127.0.0.1:7890}
mkdir -p "$TKSHOP_ROOT/logs" "$TKSHOP_ROOT/data"
LOG=$TKSHOP_ROOT/logs/chrome-watchdog.log
SAVED=$TKSHOP_ROOT/data/chrome-proxy.txt
META=$TKSHOP_ROOT/data/chrome-proxy.meta
STATE=/tmp/chrome-watchdog.down
TUIC=$PROXY_HTTP
log() { echo "$(date '+%F %T') $*" >> "$LOG"; }
cdp_ok() { curl -fsS --max-time 4 http://127.0.0.1:9223/json/version >/dev/null 2>&1; }
egress() { curl -4 -fsS --max-time 12 -x "$1" https://ipv4.icanhazip.com 2>/dev/null | tr -d '\r\n'; }

if cdp_ok; then rm -f "$STATE"; exit 0; fi
if [ ! -f "$STATE" ]; then date +%s > "$STATE"; log "CDP 9223 not answering; relaunch if still down next minute"; exit 0; fi

log "CDP 9223 still down -> relaunching Chrome"
PROXY=''; IP=''
if [ -s "$SAVED" ]; then
  P=$(head -1 "$SAVED"); OK=1
  if [ "$P" != "$TUIC" ] && [ -s "$META" ]; then
    SINCE=$(sed -n 's/^since=//p' "$META"); [ -n "$SINCE" ] && [ $(( $(date +%s) - SINCE )) -gt 6900 ] && { OK=0; log "saved NovProxy IP older than 115 min"; }
  fi
  if [ $OK = 1 ]; then IP=$(egress "$P"); [[ "$IP" =~ ^[0-9.]+$ ]] && PROXY=$P || log "saved proxy $P not working"; fi
fi
if [ -z "$PROXY" ]; then
  IP=$(egress "$TUIC"); [[ "$IP" =~ ^[0-9.]+$ ]] || { log "US-tuic has no egress either; Chrome NOT started"; exit 1; }
  PROXY=$TUIC; echo "$TUIC" > "$SAVED"; printf 'mode=tuic\nproxy=%s\negress=%s\ninfo=US-tuic\nsince=%s\n' "$TUIC" "$IP" "$(date +%s)" > "$META"
fi

for p in $(pgrep -f -- '--remote-debugging-port=9223'); do kill "$p" 2>/dev/null; done
sleep 2
rm -f $CHROME_PROFILE/SingletonLock
DISPLAY=:99 setsid "$CHROME_BIN" --remote-debugging-port=9223 --user-data-dir=$CHROME_PROFILE \
  --proxy-server="$PROXY" --no-first-run --no-default-browser-check --disable-background-networking \
  --disable-sync --window-size=1280,800 --disable-gpu --no-sandbox --disable-focus-on-load --disable-window-activation \
  >> /tmp/chromium.log 2>&1 < /dev/null &
for i in $(seq 1 25); do cdp_ok && break; sleep 1; done
if cdp_ok; then rm -f "$STATE"; echo "$IP" > /tmp/current-ip.txt; log "Chrome back up via $PROXY (egress $IP)"; else log "Chrome relaunch failed"; exit 1; fi
