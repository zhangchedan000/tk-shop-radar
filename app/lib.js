'use strict';
// TK 整店监控：公共部分（数据库、日期、飞书通知、Chrome CDP）
// 与原来的单链接销量追踪（/opt/tk-radar/app/sales-tracker）完全分开，只共用那个常驻 Chrome。
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// ---------- 配置 ----------
// 所有可调的地址和账号都在 config/tk-shop.env（模板见仓库 config/tk-shop.env.example）。
// 没有这个文件、或某项没填时，用下面的默认值（就是原服务器上的设置）。环境变量优先于文件。
const ROOT = process.env.TKSHOP_ROOT || '/opt/tk-shop';
(function loadConfig() {
  const file = process.env.TKSHOP_CONFIG || path.join(ROOT, 'config', 'tk-shop.env');
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && m[2] !== '' && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
})();
const cfg = (k, d) => process.env[k] || d;
const DATA = cfg('TKSHOP_DATA', path.join(ROOT, 'data')); // 测试时可指向别的目录
fs.mkdirSync(DATA, { recursive: true });
const CDP = cfg('CDP_HTTP', 'http://127.0.0.1:9223');
const PANEL_URL = cfg('PANEL_URL', 'https://tk.orengeshop.dpdns.org');
const VNC_URL = cfg('VNC_URL', 'https://vnc.orengeshop.dpdns.org');
const PROXY_HTTP = cfg('PROXY_HTTP', 'http://127.0.0.1:7890');   // 本机 mihomo（US-tuic）
// 多台机器分摊采集（2026-12-05）：standalone 单机（默认，和以前一样）/ main 主机 / worker 采集机
const ROLE = ['main', 'worker'].includes(cfg('TKSHOP_ROLE', '')) ? process.env.TKSHOP_ROLE : 'standalone';
const NODE_NAME = cfg('TKSHOP_NODE_NAME', ROLE === 'worker' ? require('os').hostname() : 'main');
const MAIN_URL = cfg('TKSHOP_MAIN_URL', '').replace(/\/+$/, '');   // 采集机：主机面板地址
const WORKER_TOKEN = cfg('TKSHOP_WORKER_TOKEN', '');               // 采集机：主机发给这台的密钥
// 采集机调主机接口
async function callMain(pathname, body, { method = body ? 'POST' : 'GET', timeout = 60000 } = {}) {
  if (!MAIN_URL || !WORKER_TOKEN) throw new Error('采集机没配置 TKSHOP_MAIN_URL / TKSHOP_WORKER_TOKEN');
  const r = await fetch(MAIN_URL + pathname, { method, headers: { authorization: `Bearer ${WORKER_TOKEN}`, 'x-tkshop-node': NODE_NAME, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
  const text = await r.text(); let j; try { j = JSON.parse(text); } catch { j = { error: text.slice(0, 200) }; }
  if (!r.ok) throw new Error(`主机返回 ${r.status}：${j.error || ''}`);
  return j;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- database ----------
const db = new DatabaseSync(path.join(DATA, 'shop.db'));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=10000;
CREATE TABLE IF NOT EXISTS shops(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id TEXT UNIQUE NOT NULL,
  slug TEXT, name TEXT, url TEXT NOT NULL, avatar TEXT,
  settings TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  baseline_date TEXT,
  last_crawl_at TEXT, last_status TEXT, last_error TEXT,
  total_sold INTEGER, followers TEXT, categories TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS products(
  product_id TEXT PRIMARY KEY,
  shop_id INTEGER NOT NULL,
  title TEXT, url TEXT, image TEXT, rating REAL,
  categories TEXT NOT NULL DEFAULT '[]',
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS products_shop ON products(shop_id);
CREATE TABLE IF NOT EXISTS snaps(
  product_id TEXT NOT NULL, date TEXT NOT NULL,
  sold INTEGER, sold_text TEXT, price_min REAL, price_max REAL, price_orig REAL,
  PRIMARY KEY(product_id, date)
);
CREATE TABLE IF NOT EXISTS shop_snaps(
  shop_id INTEGER NOT NULL, date TEXT NOT NULL,
  total_sold INTEGER, product_count INTEGER,
  PRIMARY KEY(shop_id, date)
);
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT, started_at TEXT, finished_at TEXT, status TEXT, detail TEXT
);
`);

// 店铺页默认排序（= TikTok 综合排名）里的位置，1 起；不在默认 20 个里的为空
try { db.exec('ALTER TABLE snaps ADD COLUMN rank INTEGER'); } catch {}
try { db.exec('ALTER TABLE shops ADD COLUMN last_full_date TEXT'); } catch {}
try { db.exec('ALTER TABLE shops ADD COLUMN mine INTEGER NOT NULL DEFAULT 0'); } catch {}   // 1 = 我的店铺（面板单独一页，不算进竞品合计）   // 最近一次全店采集的日期
// 单品监控（2026-11-24 起，取代原来的 sales-tracker）：要单独盯的商品。商品不在整店监控的店里时 products.shop_id = 0
db.exec(`CREATE TABLE IF NOT EXISTS singles(
  product_id TEXT PRIMARY KEY, shop_name TEXT, added_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  last_status TEXT, last_crawl_at TEXT, note TEXT
)`);

const DEFAULT_SETTINGS = {
  scope: 'all',            // all = 整店；categories = 只看下面这些类目
  categories: [],
  focus: ['growth', 'new'],// growth 销量增长 / new 新品提醒 / price 价格变动
  threshold: 50,           // 单品日增长 ≥ 这个数才在日报里单独列出；0 = 不单独列
  daily_limit: 100,       // 每天只记录店铺页前多少个（按销量排）；0 = 每天全店。每周一会全店采一次
  keywords: [],            // 只记录标题含这些词的商品；有关键词又没给数量时，每天滑完全店再筛
  push: 'dm',              // 飞书私聊
};
// 关键词：英文，逗号分隔；标题里包含任意一个（不分大小写）就算匹配。空 = 不筛选
function parseKeywords(v) {
  return [...new Set(String(Array.isArray(v) ? v.join(',') : v || '').split(/[,，;；、\n]/).map(x => x.trim().toLowerCase()).filter(Boolean))].slice(0, 30);
}
function matchKeywords(title, kws) {
  if (!kws || !kws.length) return true;
  const t = String(title || '').toLowerCase();
  return kws.some(k => t.includes(k));
}
function shopSettings(s) {
  let v = {}; try { v = JSON.parse(s.settings || '{}'); } catch {}
  return { ...DEFAULT_SETTINGS, ...v };
}

// ---------- dates (US Pacific, like the sales tracker) ----------
function ptParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}
// 早上跑（美西 12 点前）记到刚结束的那一天，和原来的销量追踪一致
function dataDate(d = new Date()) {
  const { date, hour } = ptParts(d);
  if (hour >= 12) return date;
  const t = new Date(date + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
}
const md = iso => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
const nowIso = () => new Date().toISOString();

// ---------- Feishu (same bot DM the sales tracker uses) ----------
function loadEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}
async function notify(text) {
  if (process.env.TKSHOP_NO_NOTIFY === '1') { console.log('[notify]', text); return; }
  if (ROLE === 'worker') {   // 采集机不直接发飞书，交给主机转发（采集机不用配飞书）
    try { await callMain('/api/node/notify', { text }); } catch (e) { console.error('转发通知失败', e.message || e); }
    return;
  }
  try {
    // 发通知的飞书应用和会话：优先用配置文件里的 FEISHU_NOTIFY_*；没填就沿用 Hermes 机器人的设置
    let appId = process.env.FEISHU_NOTIFY_APP_ID, appSecret = process.env.FEISHU_NOTIFY_APP_SECRET, chatId = process.env.FEISHU_NOTIFY_CHAT_ID;
    if (!appId || !appSecret || !chatId) {
      const hermes = cfg('HERMES_HOME', '/root/.hermes');
      const env = loadEnv(path.join(hermes, '.env'));
      const dir = JSON.parse(fs.readFileSync(path.join(hermes, 'channel_directory.json'), 'utf8'));
      const dm = (dir.platforms?.feishu || []).find(x => x.type === 'dm');
      appId = appId || env.FEISHU_APP_ID; appSecret = appSecret || env.FEISHU_APP_SECRET; chatId = chatId || dm?.id;
    }
    if (!chatId) throw new Error('找不到飞书私聊会话');
    const t = await (await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }) })).json();
    if (t.code !== 0) throw new Error(`鉴权失败 ${t.code} ${t.msg}`);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await (await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
        method: 'POST', headers: { Authorization: `Bearer ${t.tenant_access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) }), signal: AbortSignal.timeout(20000) })).json();
      if (r.code === 0) return;
      if (attempt === 3) throw new Error(`发送失败 ${r.code} ${r.msg}`);
      await sleep(3000);
    }
  } catch (e) { console.error('飞书通知失败', e.message || e); }
}

// ---------- Chrome CDP ----------
class Tab {
  static async open(url = 'about:blank') {
    const t = await (await fetch(`${CDP}/json/new?${url}`, { method: 'PUT' })).json();
    const tab = new Tab(t);
    await tab.connect();
    return tab;
  }
  constructor(t) { this.t = t; this.id = 0; this.pending = new Map(); }
  connect() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(this.t.webSocketDebuggerUrl);
      this.ws.onopen = res; this.ws.onerror = () => rej(new Error('cdp_ws_error'));
      this.ws.onmessage = ev => {
        const m = JSON.parse(ev.data);
        if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
        else if (m.method && this.onEvent) { try { this.onEvent(m); } catch {} }
      };
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('cdp_timeout_' + method)); } }, 60000);
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('page_js: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 200));
    return r.result.value;
  }
  async navigate(url) { await this.send('Page.enable').catch(() => {}); await this.send('Page.navigate', { url }); }
  async front() { await this.send('Page.bringToFront').catch(() => {}); }
  async close() { try { this.ws.close(); } catch {} await fetch(`${CDP}/json/close/${this.t.id}`).catch(() => {}); }
}

// 原来的销量追踪在用 Chrome 时就等着，不同时抢浏览器
function trackerBusy() {
  try {
    const out = require('child_process').execSync('pgrep -af "sales-tracker/(tracker|scrape)\\.js" || true', { encoding: 'utf8' });
    return out.split('\n').some(l => /tracker\.js (daily|fill)|scrape\.js/.test(l));
  } catch { return false; }
}
async function waitTrackerIdle(maxMin = 240) {
  for (let i = 0; i < maxMin && trackerBusy(); i++) await sleep(60000);
  return !trackerBusy();
}

// 同一时间只跑一个整店采集任务
function withLock(name) {
  const file = path.join(DATA, `.${name}.lock`);
  try {
    const fd = fs.openSync(file, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
  } catch {
    const pid = Number(fs.readFileSync(file, 'utf8')) || 0;
    let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
    if (alive) return false;
    fs.writeFileSync(file, String(process.pid));
  }
  process.on('exit', () => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file); } catch {} });
  return true;
}

function parseSold(text) {
  const m = String(text || '').match(/([\d][\d,.]*)\s*([KMB])?\+?\s*sold/i);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1));
}

// 「2.4K 已售」这种取整数（≥1000 且整百）和精确数（2409）之间相减没有意义：精度变了的那天不算增长
const roundedSold = v => v >= 1000 && v % 100 === 0;
const comparable = (a, b) => roundedSold(a) === roundedSold(b);
module.exports = { ROLE, NODE_NAME, MAIN_URL, callMain, cfg, VNC_URL, PROXY_HTTP, comparable, roundedSold, db, DATA, ROOT, PANEL_URL, sleep, shopSettings, parseKeywords, matchKeywords, DEFAULT_SETTINGS, dataDate, ptParts, md, nowIso, notify, Tab, waitTrackerIdle, trackerBusy, withLock, parseSold };
