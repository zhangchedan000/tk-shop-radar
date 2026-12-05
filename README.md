# TK 店铺雷达

监控 TikTok Shop 美区店铺和单品的每日销量，在网页面板上看增长、新品和爆款，每天把日报发到飞书，还能一键把商品写进飞书价格表。

这个仓库只放**程序框架**：代码、安装脚本、服务配置、配置模板。**密码和数据都不在这里**，新机器上自己填。

## 功能

- **整店监控**：每天美西 00:30 自动采集每家店（默认前 100 款，每家店每周轮到一天扫全店）。读到 0 款会隔几分钟自动重试。
- **单品监控**：盯指定商品链接的累计销量。
- **网页面板**：店铺、商品的销量增长曲线，30 天 / 7 天 / 当天对比，复制商品链接，写入飞书价格表。
- **飞书通知**：每日日报、滑块验证没自动通过时提醒。
- **自动过滑块**：TikTok 拼图滑块自动处理；没过时可以通过 VNC 网页手动点。

## 目录

| 目录 | 内容 |
|---|---|
| `app/` | 主程序：`job.js` 每日采集，`server.js` 面板，`crawl.js` 店铺页采集，`singles.js` 单品，`pricesheet.js` 飞书价格表，`captcha-*.js` / `verification.js` 过滑块，`panel.html` 面板页面 |
| `scripts/` | `chrome-proxy.sh` 切换 Chrome 代理并启动，`chrome-watchdog.sh` Chrome 挂了自动拉起，`start-novnc.sh` 虚拟桌面和 noVNC |
| `systemd/` | 后台服务和定时任务 |
| `nginx/` | 面板和 VNC 的网站配置模板 |
| `config/` | `tk-shop.env.example` 配置模板，`mihomo.example.yaml` 代理模板 |
| `install.sh` | 一键安装 / 更新 |

装好后程序在 `/opt/tk-shop`：`app/` 程序，`config/` 你填的配置，`data/` 数据库和登录信息，`logs/` 日志。

## 新机器安装

需要：Ubuntu 22.04 / 24.04 或 Debian 12，root 权限，一个美国代理节点，两个域名（面板、VNC）。

```bash
git clone https://github.com/zhangchedan000/tk-shop-radar.git
cd tk-shop-radar
sudo ./install.sh tk.你的域名.com vnc.你的域名.com
```

安装脚本会装好 Node.js 22、Chrome、mihomo、nginx、虚拟桌面和 noVNC，并设置好每天的定时采集。装完按提示做：

1. **填配置**：`nano /opt/tk-shop/config/tk-shop.env`（飞书应用、通知会话、价格表、域名）。每一项都有说明。
2. **填代理节点**：`nano /opt/tk-shop/config/mihomo/mihomo.yaml`，换成你自己的美国节点。然后 `systemctl restart tk-shop-mihomo tk-shop-chrome`。
3. **设置面板密码**：`tk-shop-passwd`
4. **设置 VNC 密码**：`htpasswd -c /etc/nginx/.htpasswd-vnc 用户名`
5. **域名解析到新机器后加 HTTPS**：`certbot --nginx -d tk.你的域名.com -d vnc.你的域名.com`
6. **试跑一次采集**：`systemctl start tk-shop-daily`，看日志 `journalctl -u tk-shop-daily -f`。第一次如果遇到滑块没自动过，打开 VNC 网址手动点一下。

## 恢复历史数据（可选）

旧服务器每天把数据备份到 Cloudflare R2（`tk-radar-videos` 桶，`backups/data-日期.tar.gz`，保留 30 天）。恢复：

```bash
# 下载最新一份备份后
tar xzf data-YYYYMMDD.tar.gz
systemctl stop tk-shop-web
cp tmp/data-backup-YYYYMMDD/db/tk-shop.db /opt/tk-shop/data/shop.db
systemctl start tk-shop-web
```

备份包里还有 `opt/tk-shop/data/auth.json`（面板密码），一起放回 `/opt/tk-shop/data/` 就能用原来的密码登录。

## 更新代码

```bash
cd tk-shop-radar && git pull && sudo ./install.sh
```

重复运行不会覆盖已经填好的配置和数据。

## 常用命令

| 做什么 | 命令 |
|---|---|
| 看服务状态 | `systemctl status tk-shop-web tk-shop-chrome tk-shop-mihomo` |
| 立刻采集一次 | `systemctl start tk-shop-daily` |
| 看采集日志 | `journalctl -u tk-shop-daily -f` |
| 加店铺 | 面板首页「添加店铺」，或 `node /opt/tk-shop/app/cli.js add <店铺链接> --limit 100` |
| 加单品 | 面板「单品」页，或 `node /opt/tk-shop/app/cli.js single add <商品链接>` |
| 改面板密码 | `tk-shop-passwd` |
| Chrome 切到自己的节点 | `/opt/tk-shop/scripts/chrome-proxy.sh tuic` |

## 说明

- 配置文件没填的项会用程序里的默认值（就是原服务器上的设置），所以原服务器不需要配置文件也能照常运行。
- 原服务器上 Chrome、代理和 VNC 的脚本还放在旧的 `/opt/tk-radar/scripts/`，服务名是 `tk-radar-*` / `tk-airport-proxy` / `novnc`；这个仓库里整理成了 `tk-shop-*`，新机器按仓库的来。
