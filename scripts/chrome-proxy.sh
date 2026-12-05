#!/usr/bin/env bash
# Switch the shared VNC Chrome (CDP 9223) to a proxy line, then (re)launch it with the same profile.
#   chrome-proxy.sh novproxy   fresh NovProxy US residential sticky IP (120 min) — used right before the single-link tracker
#   chrome-proxy.sh tuic       own US-tuic node via local mihomo 127.0.0.1:7890 (free) — default for whole-shop & idle
# Never switches while a crawl is running: waits (up to WAIT_MIN) for tracker/scrape/whole-shop jobs to finish.
# If NovProxy gives no good US residential IP, falls back to tuic and notifies Feishu.
set -u
# 配置（可在 /opt/tk-shop/config/tk-shop.env 里改）
TKSHOP_ROOT=${TKSHOP_ROOT:-/opt/tk-shop}
[ -f "$TKSHOP_ROOT/config/tk-shop.env" ] && { set -a; . "$TKSHOP_ROOT/config/tk-shop.env"; set +a; }
CHROME_BIN=${CHROME_BIN:-chromium-browser}
CHROME_PROFILE=${CHROME_PROFILE:-$CHROME_PROFILE}
PROXY_HTTP=${PROXY_HTTP:-http://127.0.0.1:7890}
mkdir -p "$TKSHOP_ROOT/logs" "$TKSHOP_ROOT/data"
MODE=${1:-tuic}
LOG=$TKSHOP_ROOT/logs/chrome-proxy.log
SAVED=$TKSHOP_ROOT/data/chrome-proxy.txt
META=$TKSHOP_ROOT/data/chrome-proxy.meta
TUIC=$PROXY_HTTP
API=${NOVPROXY_API:-'https://white.novproxy.com/white/api?region=US&num=3&time=120&format=1&type=txt'}
WAIT_MIN=${WAIT_MIN:-180}
log() { echo "$(date '+%F %T') [$MODE] $*" | tee -a "$LOG"; }
notify() { (cd "$TKSHOP_ROOT/app" && TKSHOP_QUIET=1 node --no-warnings -e 'require("./lib.js").notify(process.argv[1]).catch(()=>{})' "$1") >/dev/null 2>&1 || true; }
egress() { curl -4 -fsS --max-time 12 -x "$1" https://ipv4.icanhazip.com 2>/dev/null | tr -d '\r\n'; }
cdp_ok() { curl -fsS --max-time 4 http://127.0.0.1:9223/json/version >/dev/null 2>&1; }
# a crawl is running if any of these node processes exist (ignore our own parent service)
busy() { for p in $(pgrep -x node); do tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -qE 'sales-tracker/(tracker|scrape)\.js|tk-shop/app/job\.js' && return 0; done; return 1; }

# 1) wait until no crawl is running
waited=0
while busy; do
  [ $waited -eq 0 ] && log "a crawl is running; waiting before switching Chrome"
  if [ $waited -ge $((WAIT_MIN*60)) ]; then log "still busy after ${WAIT_MIN} min; not switching"; exit 0; fi
  sleep 30; waited=$((waited+30))
done

# 2) pick the proxy
PROXY=''; IP=''; INFO=''
if [ "$MODE" = novproxy ]; then
  SRC=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
  for attempt in 1 2 3; do
    NODES=$(curl -4 -fsS --noproxy '*' --interface "$SRC" --max-time 15 "$API" 2>/dev/null | grep -Eo '([0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{2,5}' | sort -u)
    for N in $NODES; do
      E=$(curl -4 -fsS --noproxy '' --interface "$SRC" -x "http://$N" --max-time 12 https://ipv4.icanhazip.com 2>/dev/null | tr -d '\r\n')
      [[ "$E" =~ ^[0-9.]+$ ]] || { log "node $N no egress"; continue; }
      G=$(curl -4 -fsS --noproxy '*' --max-time 8 "http://ip-api.com/json/$E?fields=status,countryCode,regionName,isp,hosting,proxy,mobile" 2>/dev/null)
      if printf '%s' "$G" | python3 -c 'import json,sys;d=json.load(sys.stdin);sys.exit(0 if d.get("status")=="success" and d.get("countryCode")=="US" and d.get("hosting") is False and d.get("proxy") is False and d.get("mobile") is False else 1)' 2>/dev/null; then
        PROXY="http://$N"; IP=$E; INFO=$(printf '%s' "$G" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("regionName",""),"/",d.get("isp",""))'); break 2
      fi
      log "node $N egress $E rejected: $G"
    done
    sleep 5
  done
  if [ -z "$PROXY" ]; then
    log "no good NovProxy US residential IP -> falling back to US-tuic"
    notify "⚠️ 单品采集：NovProxy 没取到合格的美国家宽 IP，这次先用 US-tuic 采集。请看下 NovProxy 流量/白名单。"
    MODE=tuic
  fi
fi
if [ "$MODE" = tuic ]; then
  IP=$(egress "$TUIC"); [[ "$IP" =~ ^[0-9.]+$ ]] || { log "US-tuic (mihomo 7890) has no egress; Chrome not switched"; notify "⚠️ 采集代理 US-tuic 不通，Chrome 没有切换。"; exit 1; }
  PROXY=$TUIC; INFO="US-tuic"
fi

# 3) relaunch Chrome on it (skip if it already uses this exact proxy and is healthy, tuic only)
CUR=$(for p in $(pgrep -f -- '--remote-debugging-port=9223'); do tr '\0' '\n' < /proc/$p/cmdline 2>/dev/null | sed -n 's/^--proxy-server=//p'; done | sort -u | head -1)
if [ "$MODE" = tuic ] && [ "$CUR" = "$PROXY" ] && cdp_ok; then log "Chrome already on US-tuic (egress $IP)"; echo "$PROXY" > "$SAVED"; exit 0; fi
for p in $(pgrep -f -- '--remote-debugging-port=9223'); do kill "$p" 2>/dev/null; done
for i in $(seq 1 10); do pgrep -f -- '--remote-debugging-port=9223' >/dev/null || break; sleep 1; done
rm -f $CHROME_PROFILE/SingletonLock
DISPLAY=:99 setsid "$CHROME_BIN" --remote-debugging-port=9223 --user-data-dir=$CHROME_PROFILE \
  --proxy-server="$PROXY" --no-first-run --no-default-browser-check --disable-background-networking \
  --disable-sync --window-size=1280,800 --disable-gpu --no-sandbox --disable-focus-on-load --disable-window-activation \
  >> /tmp/chromium.log 2>&1 < /dev/null &
for i in $(seq 1 25); do cdp_ok && break; sleep 1; done
if ! cdp_ok; then log "Chrome failed to start on $PROXY"; exit 1; fi
echo "$PROXY" > "$SAVED"
printf 'mode=%s\nproxy=%s\negress=%s\ninfo=%s\nsince=%s\n' "$MODE" "$PROXY" "$IP" "$INFO" "$(date +%s)" > "$META"
echo "$IP" > /tmp/current-ip.txt
log "Chrome now on $MODE $PROXY (egress $IP, $INFO)"
