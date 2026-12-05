'use strict';
// 多台机器分摊采集：主机这一侧（2026-12-05）
//
// 角色在 config/tk-shop.env 的 TKSHOP_ROLE 里选：
//   standalone（默认）一台机器全包，和以前一样，这个文件不起作用
//   main     主机：面板 + 数据库 + 自己采一部分，给采集机分任务、收数据，日报汇总发一份
//   worker   采集机：从主机领任务（worker.js），采完把数据交回主机，没有面板和数据库
//
// 主机配置：TKSHOP_WORKERS=名字:密钥,名字:密钥（每台采集机一个密钥）
// 分配：店铺和单品默认自动平均分给「在线」的机器（主机 + 最近 2 小时联系过主机的采集机），
//       面板「机器」页可以手动指定某家店 / 某个单品由哪台采；指定的机器不在线时自动改回平均分。
// 每天第一个开始采集的（主机或采集机）生成当天的分工表（plan），之后当天都按这张表来。
const { db, NODE_NAME, cfg, nowIso } = require('./lib');

db.exec(`
CREATE TABLE IF NOT EXISTS machines(
  name TEXT PRIMARY KEY, last_seen TEXT, ip TEXT, info TEXT, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS assign(
  kind TEXT NOT NULL, item TEXT NOT NULL, machine TEXT NOT NULL, PRIMARY KEY(kind, item)
);
CREATE TABLE IF NOT EXISTS plan(
  date TEXT NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL, machine TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', detail TEXT, updated_at TEXT,
  PRIMARY KEY(date, kind, item)
);
CREATE INDEX IF NOT EXISTS plan_machine ON plan(date, machine, status);
`);

const ONLINE_MIN = Number(cfg('TKSHOP_WORKER_ONLINE_MIN', 120));   // 多久内联系过主机算在线

// 密钥 → 采集机名字
function workerTokens() {
  const m = new Map();
  for (const p of cfg('TKSHOP_WORKERS', '').split(',').map(s => s.trim()).filter(Boolean)) {
    const i = p.indexOf(':');
    if (i > 0) m.set(p.slice(i + 1).trim(), p.slice(0, i).trim());
  }
  return m;
}
function workerNames() { return [...new Set(workerTokens().values())]; }
// 采集机请求的身份：密钥对得上才算
function authWorker(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  return t ? workerTokens().get(t) || null : null;
}

function touch(name, ip, info) {
  db.prepare(`INSERT INTO machines(name, last_seen, ip, info) VALUES(?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET last_seen=excluded.last_seen, ip=COALESCE(excluded.ip, ip), info=COALESCE(excluded.info, info)`)
    .run(name, nowIso(), ip || null, info ? JSON.stringify(info) : null);
}
const minutesAgo = iso => iso ? (Date.now() - Date.parse(iso)) / 60000 : Infinity;

// 现在能干活的机器：主机自己 + 在线、没被停用的采集机（主机排第一个）
function onlineMachines() {
  const rows = new Map(db.prepare('SELECT * FROM machines').all().map(r => [r.name, r]));
  const out = [NODE_NAME];
  for (const n of workerNames()) {
    const r = rows.get(n);
    if (n !== NODE_NAME && r && r.enabled !== 0 && minutesAgo(r.last_seen) <= ONLINE_MIN) out.push(n);
  }
  return out;
}

// 手动指定：machine = 'auto' 或空 → 删掉指定，回到自动
function setAssign(kind, item, machine) {
  if (!['shop', 'single'].includes(kind)) throw new Error('kind');
  if (!machine || machine === 'auto') db.prepare('DELETE FROM assign WHERE kind=? AND item=?').run(kind, String(item));
  else db.prepare('INSERT INTO assign(kind, item, machine) VALUES(?,?,?) ON CONFLICT(kind, item) DO UPDATE SET machine=excluded.machine').run(kind, String(item), machine);
}
function assignments() {
  const out = { shop: {}, single: {} };
  for (const r of db.prepare('SELECT * FROM assign').all()) out[r.kind][r.item] = r.machine;
  return out;
}

// 一组东西平均分给在线机器：手动指定且那台在线的先占位，其余每个给当前最少的那台
function distribute(kind, items, machines) {
  const manual = assignments()[kind];
  const load = new Map(machines.map(m => [m, 0]));
  const result = new Map();
  for (const it of items) { const m = manual[it]; if (m && load.has(m)) { result.set(it, m); load.set(m, load.get(m) + 1); } }
  for (const it of items) {
    if (result.has(it)) continue;
    let best = machines[0];
    for (const m of machines) if (load.get(m) < load.get(best)) best = m;
    result.set(it, best); load.set(best, load.get(best) + 1);
  }
  return result;
}

// 当天的分工表：没有就生成（店铺和单品分开各自平均）
function ensurePlan(date) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('SELECT 1 FROM plan WHERE date=? LIMIT 1').get(date)) {
      const machines = onlineMachines();
      const shops = db.prepare('SELECT id FROM shops WHERE active=1 ORDER BY id').all().map(r => String(r.id));
      const singles = db.prepare('SELECT product_id FROM singles WHERE active=1 ORDER BY added_at').all().map(r => r.product_id);
      const ins = db.prepare('INSERT INTO plan(date, kind, item, machine, updated_at) VALUES(?,?,?,?,?)');
      const now = nowIso();
      for (const [it, m] of distribute('shop', shops, machines)) ins.run(date, 'shop', it, m, now);
      for (const [it, m] of distribute('single', singles, machines)) ins.run(date, 'single', it, m, now);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function planItems(date, machine, kind, onlyPending = true) {
  return db.prepare(`SELECT item FROM plan WHERE date=? AND machine=? AND kind=?${onlyPending ? " AND status='pending'" : ''} ORDER BY rowid`)
    .all(date, machine, kind).map(r => r.item);
}
function setPlan(date, kind, item, status, detail) {
  db.prepare('UPDATE plan SET status=?, detail=?, updated_at=? WHERE date=? AND kind=? AND item=?')
    .run(status, detail ? JSON.stringify(detail) : null, nowIso(), date, kind, String(item));
}
function planRows(date) {
  return db.prepare('SELECT * FROM plan WHERE date=? ORDER BY kind, rowid').all(date).map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
}
// 把某台机器当天还没采的东西转给另一台（采集机掉线时主机接手）
function reassignPending(date, from, to) {
  return db.prepare(`UPDATE plan SET machine=?, updated_at=? WHERE date=? AND machine=? AND status='pending'`).run(to, nowIso(), date, from).changes;
}

// 采集机因为验证码没采成的（自动没过、没人处理），转给主机自己补采；返回 [[机器, 数量]]
function reclaimCaptcha(date, to) {
  const rows = db.prepare(`SELECT machine, COUNT(*) n FROM plan WHERE date=? AND machine<>? AND status IN ('captcha_timeout','skipped_captcha') GROUP BY machine`).all(date, to);
  db.prepare(`UPDATE plan SET machine=?, status='pending', detail=NULL, updated_at=? WHERE date=? AND machine<>? AND status IN ('captcha_timeout','skipped_captcha')`).run(to, nowIso(), date, to);
  return rows.map(r => [r.machine, r.n]);
}

// 面板「机器」页的数据
function overview(date) {
  const rows = new Map(db.prepare('SELECT * FROM machines').all().map(r => [r.name, r]));
  const names = [NODE_NAME, ...workerNames().filter(n => n !== NODE_NAME)];
  const plan = date ? planRows(date) : [];
  return {
    me: NODE_NAME, date, online_min: ONLINE_MIN,
    machines: names.map(n => {
      const r = rows.get(n) || {};
      const mine = plan.filter(p => p.machine === n);
      return { name: n, main: n === NODE_NAME, ip: r.ip || null, last_seen: n === NODE_NAME ? nowIso() : r.last_seen || null,
        online: n === NODE_NAME || (r.enabled !== 0 && minutesAgo(r.last_seen) <= ONLINE_MIN), enabled: r.enabled !== 0,
        info: r.info ? JSON.parse(r.info) : null,
        today: { shops: mine.filter(p => p.kind === 'shop').length, singles: mine.filter(p => p.kind === 'single').length,
          done: mine.filter(p => p.status !== 'pending').length, pending: mine.filter(p => p.status === 'pending').length } };
    }),
    assign: assignments(),
    plan: plan.map(p => ({ kind: p.kind, item: p.item, machine: p.machine, status: p.status })),
  };
}
function setEnabled(name, on) {
  db.prepare(`INSERT INTO machines(name, enabled) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled`).run(name, on ? 1 : 0);
}

module.exports = { authWorker, workerNames, touch, onlineMachines, setAssign, assignments, ensurePlan, planItems, setPlan, planRows,
  reassignPending, reclaimCaptcha, overview, setEnabled, minutesAgo };
