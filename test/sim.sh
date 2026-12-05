#!/usr/bin/env bash
# 多机分摊的模拟测试：一台主机 + 两台采集机，全在本机跑，用假浏览器（不访问 TikTok、不发飞书）。
# 用法：bash test/sim.sh [临时目录]
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
T=${1:-$(mktemp -d)}
PORT=4101
rm -rf "$T"; mkdir -p "$T"/{main,w1,w2}/config
cat > "$T/main/config/tk-shop.env" <<E
TKSHOP_ROLE=main
TKSHOP_WORKERS=w1:token-one,w2:token-two
PORT=$PORT
TKSHOP_NO_NOTIFY=1
PANEL_URL=http://127.0.0.1:$PORT
# 测试里等待时间缩短，出问题也不会卡几个小时
TKSHOP_WORKER_WAIT_MIN=3
TKSHOP_WORKER_STALE_MIN=1
E
for w in w1 w2; do tok=$([ $w = w1 ] && echo token-one || echo token-two)
cat > "$T/$w/config/tk-shop.env" <<E
TKSHOP_ROLE=worker
TKSHOP_NODE_NAME=$w
TKSHOP_MAIN_URL=http://127.0.0.1:$PORT
TKSHOP_WORKER_TOKEN=$tok
E
done
M="env TKSHOP_ROOT=$T/main node --no-warnings -r $REPO/test/fake-browser.js"
W1="env TKSHOP_ROOT=$T/w1 node --no-warnings -r $REPO/test/fake-browser.js"
W2="env FAKE_CAPTCHA_SHOP=${W2_CAPTCHA_SHOP:-} TKSHOP_ROOT=$T/w2 node --no-warnings -r $REPO/test/fake-browser.js"

# 测试数据：6 家店、5 个单品（其中 1 个单品属于第 2 家店，店铺页就能读到）
$M -e "
const { db } = require('$REPO/app/lib.js');
const now = new Date().toISOString();
for (let i = 1; i <= 6; i++) db.prepare('INSERT INTO shops(seller_id, slug, name, url, settings, created_at) VALUES(?,?,?,?,?,?)').run('s'+i, 'shop'+i, 'Test Shop '+i, 'https://shop.tiktok.com/us/store/shop'+i+'/'+i, JSON.stringify({ daily_limit: 20 }), now);
const pids = ['1730000000000002001', '1739999999999990001', '1739999999999990002', '1739999999999990003', '1739999999999990004'];
pids.forEach((p, i) => db.prepare('INSERT INTO singles(product_id, added_at, active) VALUES(?,?,1)').run(p, new Date(Date.now() + i).toISOString()));
console.log('测试数据已建好');
"
$M "$REPO/app/server.js" > "$T/main/server.log" 2>&1 & SRV=$!
trap 'kill $SRV 2>/dev/null || true' EXIT
for i in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:$PORT/login && break; sleep 0.2; done

echo "== 1. 采集机连主机"
$W1 "$REPO/app/worker.js" check
$W2 "$REPO/app/worker.js" check
echo "== 错误密钥要被拒绝"
curl -s -H 'authorization: Bearer wrong' http://127.0.0.1:$PORT/api/node/tasks; echo

echo "== 2. 手动指定：第 6 家店给 w2"
$M -e "require('$REPO/app/node.js').setAssign('shop', '6', 'w2'); console.log('ok')"

echo "== 3. 三台同时开始每日采集"
$M "$REPO/app/job.js" daily > "$T/main/job.log" 2>&1 & J=$!
$W1 "$REPO/app/worker.js" daily > "$T/w1/job.log" 2>&1 & A=$!
$W2 "$REPO/app/worker.js" daily > "$T/w2/job.log" 2>&1 & B=$!
wait $A $B $J
echo "== 4. 结果"
$M -e "
const { db, dataDate } = require('$REPO/app/lib.js'); const d = dataDate();
console.log('分工表：'); for (const r of db.prepare('SELECT machine, kind, COUNT(*) n, SUM(status=\'ok\') ok FROM plan WHERE date=? GROUP BY machine, kind').all(d)) console.log('  ', r.machine, r.kind, r.n, '个，完成', r.ok);
console.log('第 6 家店由：', db.prepare('SELECT machine FROM plan WHERE date=? AND kind=\'shop\' AND item=\'6\'').get(d).machine);
console.log('各店今天存了多少商品：', db.prepare('SELECT shop_id, product_count FROM shop_snaps WHERE date=? ORDER BY shop_id').all(d).map(r => r.shop_id + ':' + r.product_count).join('  '));
console.log('单品今天读到：', db.prepare('SELECT COUNT(*) n FROM snaps s JOIN singles g USING(product_id) WHERE s.date=? AND s.sold IS NOT NULL').get(d).n, '/ 5');
"
echo "== 5. 主机发出的日报（测试模式只打印，不发飞书）"
sed -n '/\[notify\]/,$p' "$T/main/job.log" | head -40
echo "== 6. 面板机器页接口（要登录，这里直接调内部函数）"
$M -e "const n=require('$REPO/app/node.js'); const o=n.overview(require('$REPO/app/lib.js').dataDate()); console.log(o.machines.map(m=>m.name+(m.online?' 在线':' 离线')+' 店'+m.today.shops+' 单品'+m.today.singles+' 完成'+m.today.done).join(' | '))"
echo "测试目录：$T"
