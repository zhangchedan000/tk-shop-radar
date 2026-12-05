#!/usr/bin/env node
'use strict';
// TK 整店监控面板：只监听 127.0.0.1，由 nginx 反代到 https://tk.orengeshop.dpdns.org
// 登录密码由用户在服务器上运行 tk-shop-passwd 自己设置（只存 scrypt 哈希）。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROLE, NODE_NAME, db, DATA, shopSettings, parseKeywords, matchKeywords, notify, comparable, dataDate } = require('./lib');
const { spawn } = require('child_process');
const { addSingles, applySingleResult, gotFromShop } = require('./singles');
const { addToSheet, SHEET_URL } = require('./pricesheet');

// 主机模式：给采集机分任务、收数据（standalone 单机时不加载）
const node = ROLE === 'main' ? require('./node') : null;
const job = ROLE === 'main' ? require('./job') : null;
const PORT = Number(process.env.PORT || 3092);
const AUTH = path.join(DATA, 'auth.json');
const SESS = path.join(DATA, 'sessions.json');
const PANEL = path.join(__dirname, 'panel.html');
const SESSION_DAYS = 180;

let sessions = {};
try { sessions = JSON.parse(fs.readFileSync(SESS, 'utf8')); } catch {}
const saveSessions = () => { fs.writeFileSync(SESS, JSON.stringify(sessions)); fs.chmodSync(SESS, 0o600); };
const fails = new Map(); // ip -> [timestamps]

function auth() { try { return JSON.parse(fs.readFileSync(AUTH, 'utf8')); } catch { return null; } }
function checkPassword(pw) {
  const a = auth(); if (!a) return false;
  const h = crypto.scryptSync(String(pw), Buffer.from(a.salt, 'hex'), 64);
  return crypto.timingSafeEqual(h, Buffer.from(a.hash, 'hex'));
}
function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
function loggedIn(req) {
  const t = cookies(req).tkshop_s; const s = t && sessions[t];
  if (!s) return false;
  if (s.exp < Date.now()) { delete sessions[t]; saveSessions(); return false; }
  const a = auth(); if (!a || s.v !== a.v) return false; // 改密码后旧登录全部失效
  return true;
}
const send = (res, code, body, type = 'text/html; charset=utf-8', extra = {}) => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...extra });
  res.end(body);
};
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');

const LOGIN = msg => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 · TK 店铺雷达</title><style>
:root{--bg:#f5f6f4;--s:#fff;--fg:#18201c;--m:#5f6b64;--l:#dfe4df;--a:#0f7a5c;--e:#d9481f}
@media (prefers-color-scheme:dark){:root{--bg:#111613;--s:#18201c;--fg:#e8eee9;--m:#9fada5;--l:#2b3731;--a:#43c59b;--e:#ff7a52;color-scheme:dark}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:14px/1.5 "Noto Sans SC",system-ui,sans-serif;padding:16px;box-sizing:border-box}
form{background:var(--s);border:1px solid var(--l);border-radius:14px;padding:28px;width:100%;max-width:340px;display:grid;gap:14px;box-sizing:border-box}
h1{margin:0;font-size:20px}p{margin:0;color:var(--m);font-size:13px}.e{color:var(--e)}
input{padding:10px 12px;border:1px solid var(--l);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
button{padding:10px;border:0;border-radius:8px;background:var(--a);color:var(--s);font:inherit;font-weight:600;cursor:pointer}
</style></head><body><form method="post" action="/login"><h1>TK 店铺雷达</h1>
${auth() ? '<p>输入面板密码</p>' : '<p class="e">还没有设置密码。请在服务器上运行 <b>tk-shop-passwd</b> 设置。</p>'}
${msg ? `<p class="e">${msg}</p>` : ''}
<input type="password" name="password" id="password" autocomplete="current-password" required autofocus aria-label="密码">
<button type="submit">登录</button></form></body></html>`;

// ---------- data API ----------
// 首页只要汇总（/api/summary）；点进店铺才拉这家店的商品（/api/shop/<id>）。店多了首页也快。
const shopJson = s => ({ id: s.id, name: s.name || s.slug, slug: s.slug, url: s.url, avatar: s.avatar || '', active: s.active, settings: shopSettings(s),
  baseline_date: s.baseline_date, last_crawl_at: s.last_crawl_at, last_status: s.last_status, total_sold: s.total_sold,
  followers: s.followers, categories: JSON.parse(s.categories || '[]'), mine: !!s.mine });
const daysBetween = (a, b) => (Date.parse(a) - Date.parse(b)) / 864e5;

function loadProducts(dates, shopId) {
  const idx = new Map(dates.map((d, i) => [d, i]));
  const shops = new Map(db.prepare('SELECT * FROM shops').all().map(s => [s.id, s]));
  const products = shopId ? db.prepare('SELECT * FROM products WHERE shop_id=?').all(shopId) : db.prepare('SELECT * FROM products').all();
  const snaps = !dates.length ? [] : shopId
    ? db.prepare('SELECT s.* FROM snaps s JOIN products p USING(product_id) WHERE p.shop_id=? AND s.date >= ?').all(shopId, dates[0])
    : db.prepare('SELECT * FROM snaps WHERE date >= ?').all(dates[0]);
  const byP = new Map();
  for (const s of snaps) { if (!byP.has(s.product_id)) byP.set(s.product_id, []); byP.get(s.product_id).push(s); }
  const lastSeen = new Map();
  for (const p of products) if (!lastSeen.has(p.shop_id) || p.last_seen > lastSeen.get(p.shop_id)) lastSeen.set(p.shop_id, p.last_seen);
  const out = [];
  for (const p of products) {
    const shop = shops.get(p.shop_id); if (!shop) continue;
    const st = shopSettings(shop);
    if (daysBetween(lastSeen.get(p.shop_id), p.last_seen) > 8) continue;                 // 一周多没在店铺页出现 = 下架/消失
    if (st.keywords.length && !matchKeywords(p.title, st.keywords)) continue;
    const cum = Array(dates.length).fill(null), price = Array(dates.length).fill(null), rank = Array(dates.length).fill(null);
    let orig = null;
    for (const s of byP.get(p.product_id) || []) { const i = idx.get(s.date); if (i == null) continue; cum[i] = s.sold; price[i] = s.price_min; rank[i] = s.rank ?? null; if (i === dates.length - 1) orig = s.price_orig; }
    out.push({ product_id: p.product_id, shop_id: p.shop_id, title: p.title, url: p.url, image: p.image, rating: p.rating,
      categories: JSON.parse(p.categories || '[]'), first_seen: p.first_seen, last_seen: p.last_seen, cum, price, rank, price_orig: orig });
  }
  return out;
}
const growthOf = cum => cum.map((v, i) => (v == null || i === 0 || cum[i - 1] == null || !comparable(v, cum[i - 1])) ? 0 : Math.max(0, v - cum[i - 1]));
// 某天没记到价格就用前一天的价（开头缺就用第一个有的价）
const priceFill = pr => { let last = pr.find(v => v != null) ?? null; return pr.map(v => v != null ? (last = v) : last); };
const allDates = () => db.prepare('SELECT DISTINCT date FROM snaps ORDER BY date DESC LIMIT 30').all().map(r => r.date).reverse();

let summaryCache = { key: '', at: 0, data: null };
function apiSummary() {
  const shops = db.prepare('SELECT * FROM shops ORDER BY id').all();
  const dates = allDates();
  const key = dates.join() + '|' + shops.map(s => s.id + s.last_crawl_at + s.settings + s.active).join();
  if (summaryCache.key === key && Date.now() - summaryCache.at < 120000) return summaryCache.data;
  const products = loadProducts(dates, null);
  const recent = new Set(dates.slice(-7));
  const agg = new Map(shops.map(s => [s.id, { daily: Array(dates.length).fill(0), rdaily: Array(dates.length).fill(0), n: 0, news: 0 }]));
  const scored = [];
  const baseline = new Map(shops.map(s => [s.id, s.baseline_date]));
  for (const p of products) {
    const a = agg.get(p.shop_id); if (!a) continue;
    const g = growthOf(p.cum);
    const pr = priceFill(p.price);
    g.forEach((v, i) => { a.daily[i] += v; if (v && pr[i] != null) a.rdaily[i] += v * pr[i]; });   // 预估金额 = 当日新增销量 × 当天售价
    a.n++;
    if (baseline.get(p.shop_id) && p.first_seen > baseline.get(p.shop_id) && recent.has(p.first_seen)) a.news++;
    scored.push([g[g.length - 1] || 0, p]);
  }
  scored.sort((x, y) => y[0] - x[0]);
  const data = { role: ROLE, today: new Date().toISOString().slice(0, 10), dates,
    shops: shops.map(s => { const a = agg.get(s.id); return { ...shopJson(s), daily: a.daily, rdaily: a.rdaily.map(v => Math.round(v)), product_count: a.n, new_count: a.news }; }),
    top: scored.slice(0, 8).filter(x => x[0] > 0).map(x => x[1]) };
  summaryCache = { key, at: Date.now(), data };
  return data;
}
function apiShop(id) {
  const s = db.prepare('SELECT * FROM shops WHERE id=?').get(id);
  if (!s) return null;
  const dates = allDates();
  return { dates, shop: shopJson(s), products: loadProducts(dates, id) };
}

// 单品监控：关注的商品 + 每天的累计销量 / 售价（不管它在不在整店监控的店里）
function apiSingles() {
  const dates = allDates();
  const idx = new Map(dates.map((d, i) => [d, i]));
  const shopName = new Map(db.prepare('SELECT id, name, slug FROM shops').all().map(s => [s.id, s.name || s.slug]));
  const rows = db.prepare(`SELECT s.product_id, s.shop_name, s.added_at, s.last_status, s.last_crawl_at,
      p.shop_id, p.title, p.url, p.image, p.rating, p.categories, p.first_seen, p.last_seen
    FROM singles s LEFT JOIN products p USING(product_id) WHERE s.active=1`).all();
  const snaps = !dates.length || !rows.length ? [] : db.prepare(`SELECT * FROM snaps WHERE date >= ? AND product_id IN (SELECT product_id FROM singles WHERE active=1)`).all(dates[0]);
  const byP = new Map();
  for (const x of snaps) { if (!byP.has(x.product_id)) byP.set(x.product_id, []); byP.get(x.product_id).push(x); }
  const items = rows.map(r => {
    const cum = Array(dates.length).fill(null), price = Array(dates.length).fill(null), rank = Array(dates.length).fill(null);
    let orig = null;
    for (const x of byP.get(r.product_id) || []) { const i = idx.get(x.date); if (i == null) continue; cum[i] = x.sold; price[i] = x.price_min; if (i === dates.length - 1) orig = x.price_orig; }
    return { product_id: r.product_id, shop_id: r.shop_id || 0, shop_name: r.shop_name || shopName.get(r.shop_id) || '', title: r.title || '', url: r.url || `https://shop.tiktok.com/us/pdp/${r.product_id}`,
      image: r.image || '', rating: r.rating, categories: JSON.parse(r.categories || '[]'), first_seen: r.first_seen || (r.added_at || '').slice(0, 10), last_seen: r.last_seen,
      added_at: r.added_at, last_status: r.last_status, last_crawl_at: r.last_crawl_at, cum, price, rank, price_orig: orig };
  });
  return { dates, items };
}

function readBody(req, limit = 20000) {
  return new Promise((res, rej) => { let b = ''; req.on('data', c => { b += c; if (b.length > limit) { rej(new Error('too large')); req.destroy(); } }); req.on('end', () => res(b)); });
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    if (url.pathname === '/login' && req.method === 'GET') return send(res, 200, LOGIN(''));
    if (url.pathname === '/login' && req.method === 'POST') {
      const recent = (fails.get(ip) || []).filter(t => t > Date.now() - 10 * 60000);
      if (recent.length >= 8) return send(res, 429, LOGIN('尝试次数太多，请 10 分钟后再试'));
      const pw = new URLSearchParams(await readBody(req)).get('password') || '';
      if (!auth() || !checkPassword(pw)) { recent.push(Date.now()); fails.set(ip, recent); return send(res, 401, LOGIN(auth() ? '密码不对' : '')); }
      fails.delete(ip);
      const t = crypto.randomBytes(32).toString('hex');
      sessions[t] = { exp: Date.now() + SESSION_DAYS * 864e5, v: auth().v };
      saveSessions();
      return send(res, 302, '', 'text/plain', { location: '/', 'set-cookie': `tkshop_s=${t}; Max-Age=${SESSION_DAYS * 86400}; Path=/; HttpOnly; Secure; SameSite=Lax` });
    }
    if (url.pathname === '/logout') {
      const t = cookies(req).tkshop_s; if (t && sessions[t]) { delete sessions[t]; saveSessions(); }
      return send(res, 302, '', 'text/plain', { location: '/login', 'set-cookie': 'tkshop_s=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax' });
    }
    // ---------- 采集机接口（主机模式；用每台采集机自己的密钥） ----------
    if (url.pathname.startsWith('/api/node/')) {
      if (!node) return json(res, 404, { error: '这台不是主机（TKSHOP_ROLE=main）' });
      const name = node.authWorker(req);
      if (!name) return json(res, 401, { error: '密钥不对' });
      node.touch(name, ip, null);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date') || '') ? url.searchParams.get('date') : dataDate();
      if (url.pathname === '/api/node/heartbeat' && req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        node.touch(name, ip, b.info || null);
        return json(res, 200, { ok: true, machine: name, date });
      }
      if (url.pathname === '/api/node/tasks' && req.method === 'GET') {
        node.ensurePlan(date);
        if (url.searchParams.get('phase') === 'singles') {
          const pids = [];
          for (const pid of node.planItems(date, name, 'single')) {
            const sold = gotFromShop(pid, date);   // 当天店铺页已经读到了，不用再打开
            if (sold != null) { db.prepare('UPDATE singles SET last_status=? WHERE product_id=?').run('ok', pid); node.setPlan(date, 'single', pid, 'ok', { pid, status: 'ok', sold, from: 'shop' }); }
            else pids.push(pid);
          }
          return json(res, 200, { date, machine: name, pids });
        }
        const ids = node.planItems(date, name, 'shop').map(Number);
        const rows = ids.length ? db.prepare(`SELECT * FROM shops WHERE id IN (${ids.join(',')}) ORDER BY id`).all() : [];
        return json(res, 200, { date, machine: name, shops: rows.map(s => ({ id: s.id, seller_id: s.seller_id, slug: s.slug, name: s.name, url: s.url, mine: s.mine, settings: s.settings, limit: job.shopLimit(s, date) })) });
      }
      if (url.pathname === '/api/node/result' && req.method === 'POST') {
        const b = JSON.parse(await readBody(req, 16e6));
        if (b.kind === 'shop') {
          const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(Number(b.id));
          if (!shop) return json(res, 404, { error: 'shop not found' });
          const r = b.res || { ok: false, status: 'error' };
          r.items = new Map((r.items || []).map(it => [String(it.id), { ...it, cats: new Set(it.cats || []) }]));
          job.applyShopResult(shop, date, r);
          const sum = { shop: shop.id, status: r.status, n: r.items.size, scanned: r.scanned, full: !!r.full, mb: r.mb, views: r.views };
          node.setPlan(date, 'shop', shop.id, r.status, sum);
          return json(res, 200, { ok: true, ...sum });
        }
        if (b.kind === 'single' && /^\d{15,22}$/.test(String(b.id))) {
          const status = b.status || (b.r && b.r.status) || 'error';
          if (b.r) applySingleResult(String(b.id), b.r, date);
          else db.prepare('UPDATE singles SET last_status=?, last_crawl_at=? WHERE product_id=?').run(status, new Date().toISOString(), String(b.id));
          node.setPlan(date, 'single', String(b.id), status, { pid: String(b.id), status, sold: b.r ? b.r.sold : null, from: 'page' });
          return json(res, 200, { ok: true, pid: String(b.id), status });
        }
        return json(res, 400, { error: 'bad result' });
      }
      if (url.pathname === '/api/node/notify' && req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        if (b.text) await notify(String(b.text).slice(0, 4000));
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/node/done' && req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        node.touch(name, ip, b.info || null);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    }
    if (!loggedIn(req)) {
      if (url.pathname.startsWith('/api/')) return json(res, 401, { error: 'login' });
      return send(res, 302, '', 'text/plain', { location: '/login' });
    }
    if (url.pathname === '/' && req.method === 'GET') return send(res, 200,
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
      + '<style>body{margin:0}img{max-width:100%}[hidden]{display:none!important}:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}</style>'
      + fs.readFileSync(PANEL, 'utf8'));
    if (url.pathname === '/api/summary') return json(res, 200, apiSummary());
    const ms = url.pathname.match(/^\/api\/shop\/(\d+)$/);
    if (ms) { const d = apiShop(Number(ms[1])); return d ? json(res, 200, d) : json(res, 404, { error: 'not found' }); }
    if (url.pathname === '/api/singles' && req.method === 'GET') return json(res, 200, apiSingles());
    if (url.pathname === '/api/singles' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      if (Array.isArray(b.add)) {
        const links = b.add.map(String).map(x => x.trim()).filter(Boolean).slice(0, 50);
        const r = addSingles(links);
        if (r.added.length) spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'job.js'), 'singles', ...r.added], { detached: true, stdio: 'ignore' }).unref();
        return json(res, 200, r);
      }
      if (Array.isArray(b.remove)) {
        const ids = b.remove.map(String).filter(x => /^\d{15,22}$/.test(x));
        for (const id of ids) db.prepare('UPDATE singles SET active=0 WHERE product_id=?').run(id);
        return json(res, 200, { removed: ids });
      }
      return json(res, 400, { error: 'bad request' });
    }
    // 机器页：在线情况、今天的分工、手动指定
    if (url.pathname === '/api/nodes' && req.method === 'GET') {
      if (!node) return json(res, 200, { role: ROLE });
      const date = dataDate();
      return json(res, 200, { role: ROLE, ...node.overview(date),
        shops: db.prepare('SELECT id, name, slug, mine, active FROM shops ORDER BY id').all().map(s => ({ id: s.id, name: s.name || s.slug, mine: !!s.mine, active: !!s.active })),
        singles: db.prepare('SELECT s.product_id pid, p.title, s.shop_name FROM singles s LEFT JOIN products p USING(product_id) WHERE s.active=1 ORDER BY s.added_at').all() });
    }
    if (url.pathname === '/api/assign' && req.method === 'POST') {
      if (!node) return json(res, 400, { error: '单机模式不用分配' });
      const b = JSON.parse(await readBody(req));
      const items = Array.isArray(b.items) ? b.items : [b.item];
      for (const it of items) node.setAssign(b.kind, String(it), b.machine);
      return json(res, 200, { ok: true, assign: node.assignments() });
    }
    if (url.pathname === '/api/nodes/enabled' && req.method === 'POST') {
      if (!node) return json(res, 400, { error: '单机模式' });
      const b = JSON.parse(await readBody(req));
      if (!b.name || b.name === NODE_NAME) return json(res, 400, { error: '不能停用主机' });
      node.setEnabled(String(b.name), !!b.on);
      return json(res, 200, { ok: true });
    }
    // 写进飞书价格表（计算公式 → 美国）：一次最多 10 个，面板会分批调用
    if (url.pathname === '/api/pricesheet' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      const pids = (Array.isArray(b.pids) ? b.pids : []).map(String).filter(x => /^\d{15,22}$/.test(x)).slice(0, 10);
      if (!pids.length) return json(res, 400, { error: 'no pids' });
      try { return json(res, 200, { results: await addToSheet(pids), url: SHEET_URL }); }
      catch (e) { console.error('pricesheet', e); return json(res, 502, { error: String(e.message).slice(0, 200) }); }
    }
    // 面板加店铺：交给 cli.js add（和飞书机器人同一套），识别结果用飞书通知；第一次全店读取由 job.js 完成后另行通知
    if (url.pathname === '/api/shops' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      const links = (Array.isArray(b.add) ? b.add : []).map(String).map(x => x.trim()).filter(x => /^https?:\/\/\S+$/.test(x)).slice(0, 10);
      if (!links.length) return json(res, 400, { error: 'no links' });
      const limit = [0, 50, 100, 200].includes(Number(b.limit)) ? Number(b.limit) : 100;
      const child = spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'cli.js'), 'add', ...links, '--limit', String(limit), ...(b.mine ? ['--mine'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { out += c; });
      child.on('close', () => { Promise.resolve(notify(`【整店监控】面板加店铺：\n${out.trim().slice(0, 1500) || '没有输出，请看 journalctl -u tk-shop-web'}`)).catch(() => {}); });
      return json(res, 200, { queued: links.length, limit });
    }
    const m = url.pathname.match(/^\/api\/shops\/(\d+)\/settings$/);
    if (m && req.method === 'POST') {
      const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(Number(m[1]));
      if (!shop) return json(res, 404, { error: 'not found' });
      const b = JSON.parse(await readBody(req));
      const st = shopSettings(shop);
      if (b.scope === 'all' || b.scope === 'categories') st.scope = b.scope;
      if (Array.isArray(b.categories)) st.categories = b.categories.map(String).slice(0, 50);
      if (Array.isArray(b.focus)) st.focus = b.focus.filter(x => ['growth', 'new', 'price'].includes(x));
      if (b.threshold != null) st.threshold = Math.max(0, Number(b.threshold) || 0);
      if (b.daily_limit != null) st.daily_limit = Math.max(0, Math.floor(Number(b.daily_limit) || 0));
      if (b.keywords != null) st.keywords = parseKeywords(b.keywords);
      db.prepare('UPDATE shops SET settings=?, active=? WHERE id=?').run(JSON.stringify(st), b.active === false ? 0 : 1, shop.id);
      return json(res, 200, { ok: true, settings: st });
    }
    send(res, 404, 'not found', 'text/plain');
  } catch (e) { console.error(e); send(res, 500, 'error', 'text/plain'); }
}).listen(PORT, '127.0.0.1', () => console.log('tk-shop panel on 127.0.0.1:' + PORT));
