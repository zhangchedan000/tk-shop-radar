#!/usr/bin/env bash
# TK 店铺雷达 一键安装（Ubuntu / Debian，用 root 运行）
#
#   git clone https://github.com/zhangchedan000/tk-shop-radar.git
#   cd tk-shop-radar
#   sudo ./install.sh                                   # 只装程序和服务
#   sudo ./install.sh tk.example.com vnc.example.com    # 同时配好 nginx 站点
#
# 可以重复运行：用来更新代码（git pull 之后再跑一次）。不会覆盖 config/ 和 data/ 里已有的文件。
set -euo pipefail

ROOT=/opt/tk-shop
SRC=$(cd "$(dirname "$0")" && pwd)
PANEL_DOMAIN=${1:-}
VNC_DOMAIN=${2:-}

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[注意] %s\033[0m\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "请用 root 运行：sudo ./install.sh"; exit 1; }
command -v apt-get >/dev/null || { echo "目前只支持 Ubuntu / Debian（apt）"; exit 1; }
ARCH=$(dpkg --print-architecture)

say "1/7 安装系统软件（nginx、虚拟桌面、VNC、中文字体等）"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg sqlite3 gzip python3 tzdata \
  nginx apache2-utils certbot python3-certbot-nginx \
  xvfb x11vnc novnc websockify openbox fonts-noto-cjk >/dev/null

say "2/7 安装 Node.js 22（程序用到 node:sqlite，需要 22.5 以上）"
need_node=1
if command -v node >/dev/null; then
  v=$(node -p 'process.versions.node'); maj=${v%%.*}; min=$(echo "$v" | cut -d. -f2)
  if [ "$maj" -gt 22 ] || { [ "$maj" -eq 22 ] && [ "$min" -ge 5 ]; }; then need_node=0; fi
fi
if [ $need_node = 1 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "Node $(node -v)"

say "3/7 安装浏览器"
if command -v google-chrome-stable >/dev/null || command -v chromium-browser >/dev/null || command -v chromium >/dev/null; then
  echo "已经装了浏览器，跳过"
elif [ "$ARCH" = amd64 ]; then
  curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg
  echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list
  apt-get update -qq && apt-get install -y -qq google-chrome-stable >/dev/null
else
  apt-get install -y -qq chromium >/dev/null || apt-get install -y -qq chromium-browser >/dev/null
  warn "不是 x86 机器，装的是 Chromium：记得在 tk-shop.env 里把 CHROME_BIN 改成 chromium 或 chromium-browser"
fi

say "4/7 安装本机代理 mihomo"
if [ ! -x /usr/local/bin/mihomo ]; then
  case "$ARCH" in amd64) MA=amd64-compatible ;; arm64) MA=arm64 ;; *) MA=$ARCH ;; esac
  URL=$(curl -fsSL https://api.github.com/repos/MetaCubeX/mihomo/releases/latest \
        | grep -o "https://[^\"]*mihomo-linux-${MA}-v[0-9.]*\.gz" | head -1)
  [ -n "$URL" ] || { echo "没找到 mihomo 下载地址，请手动放到 /usr/local/bin/mihomo"; exit 1; }
  curl -fsSL "$URL" | gunzip > /usr/local/bin/mihomo && chmod 755 /usr/local/bin/mihomo
fi
/usr/local/bin/mihomo -v | head -1

say "5/7 复制程序到 $ROOT"
mkdir -p "$ROOT"/{app,scripts,config/mihomo,data,logs}
chmod 700 "$ROOT/data" "$ROOT/config"
cp -f "$SRC"/app/* "$ROOT/app/"
cp -f "$SRC"/scripts/* "$ROOT/scripts/" && chmod 755 "$ROOT"/scripts/*.sh
[ -f "$ROOT/config/tk-shop.env" ] || { cp "$SRC/config/tk-shop.env.example" "$ROOT/config/tk-shop.env"; chmod 600 "$ROOT/config/tk-shop.env"; NEW_ENV=1; }
[ -f "$ROOT/config/mihomo/mihomo.yaml" ] || { cp "$SRC/config/mihomo.example.yaml" "$ROOT/config/mihomo/mihomo.yaml"; chmod 600 "$ROOT/config/mihomo/mihomo.yaml"; NEW_MIHOMO=1; }
cat > /usr/local/bin/tk-shop-passwd <<'EOF'
#!/bin/sh
exec /usr/bin/node --no-warnings /opt/tk-shop/app/passwd.js
EOF
chmod 755 /usr/local/bin/tk-shop-passwd

say "6/7 安装后台服务和定时任务"
cp -f "$SRC"/systemd/* /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q tk-shop-novnc.service tk-shop-mihomo.service tk-shop-chrome.service tk-shop-web.service \
  tk-shop-chrome-watchdog.timer tk-shop-daily.timer
systemctl restart tk-shop-novnc.service tk-shop-web.service
systemctl restart tk-shop-mihomo.service || true
systemctl start tk-shop-chrome-watchdog.timer tk-shop-daily.timer
if [ -z "${NEW_MIHOMO:-}" ]; then systemctl restart tk-shop-chrome.service || warn "Chrome 没启动成功，先检查代理：journalctl -u tk-shop-chrome"; fi

say "7/7 网站（nginx）"
if [ -n "$PANEL_DOMAIN" ]; then
  sed "s/__PANEL_DOMAIN__/$PANEL_DOMAIN/g" "$SRC/nginx/tk-panel.conf.template" > /etc/nginx/sites-available/tk-panel.conf
  ln -sf /etc/nginx/sites-available/tk-panel.conf /etc/nginx/sites-enabled/tk-panel.conf
fi
if [ -n "$VNC_DOMAIN" ]; then
  sed "s/__VNC_DOMAIN__/$VNC_DOMAIN/g" "$SRC/nginx/vnc.conf.template" > /etc/nginx/sites-available/tk-vnc.conf
  ln -sf /etc/nginx/sites-available/tk-vnc.conf /etc/nginx/sites-enabled/tk-vnc.conf
  [ -f /etc/nginx/.htpasswd-vnc ] || warn "还没设置 VNC 登录密码：htpasswd -c /etc/nginx/.htpasswd-vnc 用户名"
fi
if [ -n "$PANEL_DOMAIN$VNC_DOMAIN" ]; then nginx -t && systemctl reload nginx; else echo "没给域名，跳过 nginx（以后可以重新运行：./install.sh 面板域名 VNC域名）"; fi

say "安装完成。还要做的："
n=1
[ -n "${NEW_ENV:-}" ] && { echo "  $n. 填配置：nano $ROOT/config/tk-shop.env（飞书、域名等），填完 systemctl restart tk-shop-web"; n=$((n+1)); }
[ -n "${NEW_MIHOMO:-}" ] && { echo "  $n. 填美国节点：nano $ROOT/config/mihomo/mihomo.yaml，然后 systemctl restart tk-shop-mihomo tk-shop-chrome"; n=$((n+1)); }
[ -f "$ROOT/data/auth.json" ] || { echo "  $n. 设置面板密码：tk-shop-passwd"; n=$((n+1)); }
[ -n "$PANEL_DOMAIN" ] && { echo "  $n. 域名解析到本机后加 HTTPS：certbot --nginx -d $PANEL_DOMAIN${VNC_DOMAIN:+ -d $VNC_DOMAIN}"; n=$((n+1)); }
echo "  $n. 要恢复历史数据：把备份里的 tk-shop.db 放到 $ROOT/data/shop.db（详见 README）"
echo
echo "检查：systemctl status tk-shop-web tk-shop-chrome tk-shop-mihomo；手动采集一次：systemctl start tk-shop-daily"
