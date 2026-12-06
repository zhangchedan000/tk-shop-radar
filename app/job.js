#!/usr/bin/env node
'use strict';
// 用法:
//   node job.js daily          每天定时：采集所有启用的店铺，写入当天数据，飞书发日报
//   node job.js shop <id>      只采集一家（刚加进来时建立基准）
//   node job.js singles [pid ...]   只读单品（不给 pid = 全部；刚加进来的单品用它马上读一次）
const { ROLE, NODE_NAME, VNC_URL, db, PANEL_URL, sleep, shopSettings, matchKeywords, dataDate, md, nowIso, notify, waitTrackerIdle, withLock, comparable } = require('./lib');
const { crawl } = require('./crawl');
const { collectSingles } = require('./singles');

// 单品遇到验证码、自动滑没过时的提醒（每次需要人工都发）
const singleCaptcha = async (label, info = {}) => notify(`【单品监控】读取「${label}」时遇到 TikTok 验证码，自动验证未完成，已暂停等待人工处理。\n请到 VNC 手动完成验证：${VNC_URL}\n完成后会自动继续（最多等 ${info.waitMin ?? 90} 分钟）。`);

// 日报里的单品段落：昨天到今天每个单品卖了多少
function singlesReport(date, results) {
  const rows = db.prepare(`SELECT s.product_id pid, p.title, s.shop_name,
      (SELECT sold FROM snaps WHERE product_id=s.product_id AND date=?) now,
      (SELECT sold FROM snaps WHERE product_id=s.product_id AND date<? AND sold IS NOT NULL ORDER BY date DESC LIMIT 1) prev,
      (SELECT price_min FROM snaps WHERE product_id=s.product_id AND date<=? AND price_min IS NOT NULL ORDER BY date DESC LIMIT 1) price
    FROM singles s LEFT JOIN products p ON p.product_id=s.product_id WHERE s.active=1`).all(date, date, date);
  const ok = results.filter(r => r.status === 'ok').length;
  const bad = results.filter(r => r.status !== 'ok');
  const grow = rows.filter(r => r.now != null && r.prev != null && comparable(r.now, r.prev)).map(r => ({ ...r, g: Math.max(0, r.now - r.prev) })).sort((a, b) => b.g - a.g);
  const total = grow.reduce((a, r) => a + r.g, 0), money = grow.reduce((a, r) => a + r.g * (r.price || 0), 0);
  const short = t => (t || '').replace(/^【[^】]*】/, '').slice(0, 28);
  const lines = [`【单品监控】${md(date)}（美西）监控 ${rows.length} 个｜读到 ${ok}｜昨日共 +${fmt(total)} 件，预估 $${fmt(Math.round(money))}`];
  if (grow.length) lines.push('增长 Top：', ...grow.slice(0, 10).filter(r => r.g > 0).map(r => `+${fmt(r.g)}  ${short(r.title) || r.pid}（累计 ${fmt(r.now)}${r.price ? `，$${r.price}` : ''}）`));
  if (bad.length) lines.push(`没读到 ${bad.length} 个：` + [...new Set(bad.map(r => r.status))].join('、'));
  lines.push(`面板：${PANEL_URL}#singles`);
  return lines.join('\n');
}

const fmt = n => Number(n || 0).toLocaleString('en-US');

function save(shop, res, date) {
  const now = nowIso();
  const upP = db.prepare(`INSERT INTO products(product_id, shop_id, title, url, image, rating, categories, first_seen, last_seen)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(product_id) DO UPDATE SET title=COALESCE(excluded.title, title), url=excluded.url,
      image=CASE WHEN excluded.image<>'' THEN excluded.image ELSE image END, rating=COALESCE(excluded.rating, rating),
      categories=excluded.categories, last_seen=excluded.last_seen, shop_id=excluded.shop_id`);
  const getCats = db.prepare('SELECT categories FROM products WHERE product_id=?');
  const upS = db.prepare(`INSERT INTO snaps(product_id, date, sold, sold_text, price_min, price_max, price_orig, rank) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(product_id, date) DO UPDATE SET sold=COALESCE(excluded.sold, sold), sold_text=COALESCE(excluded.sold_text, sold_text),
      price_min=COALESCE(excluded.price_min, price_min), price_max=COALESCE(excluded.price_max, price_max), price_orig=excluded.price_orig, rank=excluded.rank`);
  db.exec('BEGIN IMMEDIATE');   // 一开始就拿写锁：多台机器同时交数据时排队等，而不是直接报 database is locked
  try {
    for (const it of res.items.values()) {
      let cats = []; try { cats = JSON.parse(getCats.get(it.id)?.categories || '[]'); } catch {}
      const merged = [...new Set([...cats, ...it.cats])];
      upP.run(it.id, shop.id, it.title || null, it.url, it.image || '', it.rating, JSON.stringify(merged), date, date);
      upS.run(it.id, date, it.sold, it.sold_text, it.price_min, it.price_max, it.price_orig, it.rank ?? null);
    }
    const h = res.header || {};
    const total = h.sold ? Math.round(parseFloat(h.sold.replace(/,/g, '')) * ({ K: 1e3, M: 1e6 }[(h.sold.match(/[KM]/i) || [''])[0].toUpperCase()] || 1)) : null;
    db.prepare(`INSERT INTO shop_snaps(shop_id, date, total_sold, product_count) VALUES(?,?,?,?)
      ON CONFLICT(shop_id, date) DO UPDATE SET total_sold=excluded.total_sold, product_count=excluded.product_count`)
      .run(shop.id, date, Number.isFinite(total) ? total : null, res.items.size);
    db.prepare(`UPDATE shops SET name=COALESCE(?, name), avatar=COALESCE(?, avatar), total_sold=?, followers=?, categories=COALESCE(?, categories), last_crawl_at=?, last_status='ok', last_error=NULL,
      baseline_date=COALESCE(baseline_date, ?) WHERE id=?`)
      .run(h.name || null, h.avatar && !/1594805258216454/.test(h.avatar) ? h.avatar : null, Number.isFinite(total) ? total : null, h.followers || null, res.cats ? JSON.stringify(res.cats) : null, now, date, shop.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// 日报里一家店的那一段（按这家店自己的设置）
function shopReport(shop, date) {
  const st = shopSettings(shop);
  let prods = db.prepare('SELECT * FROM products WHERE shop_id=?').all(shop.id);
  if (st.keywords.length) prods = prods.filter(p => matchKeywords(p.title, st.keywords));
  if (st.scope === 'categories' && st.categories.length) prods = prods.filter(p => JSON.parse(p.categories || '[]').some(c => st.categories.includes(c)));
  const snap = db.prepare('SELECT * FROM snaps WHERE product_id=? AND date<=? ORDER BY date DESC LIMIT 2');
  const pd = new Date(date + 'T12:00:00Z'); pd.setUTCDate(pd.getUTCDate() - 1); const prevDay = pd.toISOString().slice(0, 10);
  let total = 0, compared = 0;
  const growth = [], news = [], price = [];
  for (const p of prods) {
    const [a, b] = snap.all(p.product_id, date);
    if (!a || a.date !== date) continue;
    if (p.first_seen === date && shop.baseline_date !== date) news.push({ p, a });
    if (b && b.date === prevDay && a.sold != null && b.sold != null && comparable(a.sold, b.sold)) {
      const g = Math.max(0, a.sold - b.sold); total += g; compared++;
      if (st.threshold > 0 && g >= st.threshold) growth.push({ p, g });
      if (a.price_min != null && b.price_min != null && a.price_min !== b.price_min) price.push({ p, from: b.price_min, to: a.price_min });
    }
  }
  const short = t => (t || '').replace(/\s+/g, ' ').slice(0, 40);
  const lines = [`【${shop.name || shop.slug}】${prods.length} 款${st.keywords.length ? `（关键词：${st.keywords.join(' / ')}）` : ''}${st.scope === 'categories' ? `（只看 ${st.categories.join('/')}）` : ''}`];
  if (shop.baseline_date === date) lines.push('  今天第一次采集，已建立基准，明天开始算增长');
  else if (st.focus.includes('growth')) {
    lines.push(`  昨日增长 +${fmt(total)}（${compared} 款可对比）`);
    growth.sort((x, y) => y.g - x.g).slice(0, 8).forEach(x => lines.push(`  · +${fmt(x.g)}  ${short(x.p.title)}`));
  }
  if (st.focus.includes('new') && news.length) {
    lines.push(`  新品 ${news.length} 款`);
    news.slice(0, 8).forEach(x => lines.push(`  · ${short(x.p.title)}  $${x.a.price_min ?? '-'}`));
  }
  if (st.focus.includes('price') && price.length) {
    lines.push(`  价格变动 ${price.length} 款`);
    price.slice(0, 8).forEach(x => lines.push(`  · $${x.from} → $${x.to}  ${short(x.p.title)}`));
  }
  return lines.join('\n');
}

// 这家店今天读多少：每天只读前 N 个；每家店每周固定一天、或超过 8 天没全店过 → 全店。force: 'full' 全店 / 'top' 只读前 N
function shopLimit(shop, date, force) {
  const st = shopSettings(shop);
  // 每家店固定在一周的某一天扫全店（按店铺编号错开），店多了每天的工作量也均匀；超过 8 天没全店过也补一次
  const weekday = new Date(date + 'T12:00:00Z').getUTCDay();
  const daysSinceFull = shop.last_full_date ? (Date.parse(date) - Date.parse(shop.last_full_date)) / 864e5 : 99;
  // force==='top'：只读前 N 个（补采用，2026-12-03）
  const full = force !== 'top' && (force === 'full' || !st.daily_limit || weekday === shop.id % 7 || daysSinceFull >= 8);
  return full ? 0 : st.daily_limit;
}

// 采集结果写进数据库（本机采的和采集机交上来的都走这里）
function applyShopResult(shop, date, res) {
  const st = shopSettings(shop);
  if (!res.ok) {
    db.prepare(`UPDATE shops SET last_status=?, last_error=?, last_crawl_at=? WHERE id=?`).run(res.status, res.status, nowIso(), shop.id);
    return res;
  }
  // 有关键词时只保留标题匹配的商品（排名仍是它在整个店铺页里的位置）
  res.scanned = res.items.size;
  if (st.keywords.length) res.items = new Map([...res.items].filter(([, it]) => matchKeywords(it.title, st.keywords)));
  save(shop, res, date);
  // 读到 0 款不算全店采过（2026-12-03：页面偶尔没加载出来，之前会被当成已完成全店）
  if (res.full && res.status === 'ok') db.prepare('UPDATE shops SET last_full_date=? WHERE id=?').run(date, shop.id);
  return res;
}

async function crawlAndSave(shop, date, force) {
  const onCaptcha = async (label, info = {}) => {
    db.prepare(`UPDATE shops SET last_status='captcha' WHERE id=?`).run(shop.id);
    // 每次需要人工都提醒（同一家店滑到一半再次出验证码时，之前会因为已经提醒过而不发，白等 90 分钟）
    await notify(`【整店监控】采集「${label}」时遇到 TikTok 验证码，自动验证未完成，已暂停等待人工处理。\n请到 VNC 手动完成验证：${VNC_URL}\n完成后会自动继续（最多等 ${info.waitMin ?? 90} 分钟）。`);
  };
  const res = await crawl(shop, { onCaptcha, limit: shopLimit(shop, date, force) });
  return applyShopResult(shop, date, res);
}

// 一组店铺依次采集（单机和主机共用）。读到 0 款多半是页面偶尔没加载出来：隔几分钟再试，最多再试 2 次（2026-12-03）
async function runShops(shops, date, force, onEach) {
  const results = [];
  for (let i = 0; i < shops.length; i++) {
    const shop = shops[i];
    if (i > 0) await sleep((40 + Math.random() * 50) * 1000);
    let res;
    for (let attempt = 0; ; attempt++) {
      try { res = await crawlAndSave(shop, date, force); } catch (e) { res = { ok: false, status: 'error', error: e.message }; db.prepare(`UPDATE shops SET last_status='error', last_error=? WHERE id=?`).run(String(e.message).slice(0, 300), shop.id); }
      if (res.status !== 'empty' || attempt >= 2) break;
      console.log(JSON.stringify({ shop: shop.id, status: 'empty', retry: attempt + 1 }));
      await sleep((180 + Math.random() * 120) * 1000);
    }
    const r = { shop: shop.id, status: res.status, n: res.items ? res.items.size : 0, scanned: res.scanned, full: !!res.full, mb: res.mb, views: res.views };
    results.push(r);
    console.log(JSON.stringify(r));
    if (onEach) onEach(r);
    if (res.status === 'captcha_timeout') {   // 没人处理验证码，剩下的今天先不跑
      for (const s of shops.slice(i + 1)) { const x = { shop: s.id, status: 'skipped_captcha' }; results.push(x); if (onEach) onEach(x); }
      break;
    }
  }
  return results;
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  // 同一时间只跑一个采集：别的任务在跑就排队等（最多 6 小时），不直接退出
  let gotLock = withLock('crawl');
  for (let i = 0; !gotLock && i < 360; i++) { await sleep(60000); gotLock = withLock('crawl'); }
  if (!gotLock) { console.log('等了 6 小时还有别的整店采集任务在跑，放弃'); return; }
  const date = dataDate();
  const run = db.prepare('INSERT INTO runs(kind, started_at, status) VALUES(?,?,?)').run(cmd === 'shop' ? `shop:${arg}` : cmd === 'singles' ? 'singles' : 'daily', nowIso(), 'running');
  const finish = (status, detail) => db.prepare('UPDATE runs SET finished_at=?, status=?, detail=? WHERE id=?').run(nowIso(), status, JSON.stringify(detail), run.lastInsertRowid);

  if (!(await waitTrackerIdle())) { finish('skipped', 'sales tracker busy'); await notify('【整店监控】原来的销量追踪一直在用浏览器，今天的整店采集没跑。'); return; }

  const shops = cmd === 'shop'
    ? db.prepare('SELECT * FROM shops WHERE id=?').all(Number(arg))
    : db.prepare('SELECT * FROM shops WHERE active=1 ORDER BY id').all();
  if (cmd === 'singles') {   // 只读单品
    const only = process.argv.slice(3).filter(x => /^\d{15,22}$/.test(x));
    const res = await collectSingles(date, { onCaptcha: singleCaptcha, only: only.length ? only : null, force: !!only.length, metaOnly: true });   // 临时读：只补资料
    finish('done', res);
    console.log(JSON.stringify(res));
    if (only.length) {   // 刚加进来的：告诉用户读到了没有
      const got = res.filter(r => r.status === 'ok');
      const names = got.map(r => (db.prepare('SELECT title FROM products WHERE product_id=?').get(r.pid) || {}).title || r.pid);
      await notify(`【单品监控】已加入 ${only.length} 个，读到 ${got.length} 个${got.length ? '：\n' + names.map((t, i) => `· ${t.slice(0, 40)}（累计 ${fmt(got[i].sold)}）`).join('\n') : ''}`
        + (got.length < only.length ? `\n没读到的明天定时任务会再试。` : '') + `\n每天的销量增长从下一轮定时任务（美西 00:30）开始记。\n面板：${PANEL_URL}#singles`);
    }
    return;
  }
  if (!shops.length && cmd === 'shop') { finish('ok', 'no shops'); return; }

  // 主机模式的每日采集：按分工表只采自己那份，等采集机交完再汇总发日报
  if (ROLE === 'main' && cmd === 'daily' && !arg) return mainDaily(date, finish);

  const results = await runShops(shops, date, cmd === 'shop' ? (process.argv[4] === 'top' ? 'top' : 'full') : arg);
  // 店铺扫完接着读单品（店铺页当天扫到的不重复打开）；店铺那边已经因为验证码停下的话，单品今天也先不读
  let singleRes = null;
  if (cmd !== 'shop' && !results.some(r => r.status === 'captcha_timeout') && db.prepare('SELECT COUNT(*) n FROM singles WHERE active=1').get().n) {
    try { singleRes = await collectSingles(date, { onCaptcha: singleCaptcha }); }
    catch (e) { singleRes = [{ status: 'error', error: e.message }]; }
    console.log('singles', JSON.stringify(singleRes.reduce((a, r) => (a[r.status] = (a[r.status] || 0) + 1, a), {})));
  }
  finish('done', { shops: results, singles: singleRes });

  await notify(buildMessage(cmd, shops, results, singleRes, date));
}

function buildMessage(cmd, shops, results, singleRes, date, extra) {
  const fresh = shops.length ? db.prepare('SELECT * FROM shops WHERE id IN (' + shops.map(s => s.id).join(',') + ')').all() : [];
  const okIds = new Set(results.filter(r => r.status === 'ok').map(r => r.shop));
  const failed = fresh.filter(s => !okIds.has(s.id));   // 读到 0 款也算没采到，要在日报里写出来
  const parts = [];
  if (cmd === 'shop') {
    const s = fresh[0];
    if (okIds.has(s.id)) parts.push(shops[0].baseline_date
      ? `【整店监控】「${s.name || s.slug}」已重新采集，读到 ${results[0].n} 款商品${results[0].scanned !== results[0].n ? `（全店 ${results[0].scanned} 款里符合关键词的）` : ''}。\n面板：${PANEL_URL}`
      : `【整店监控】已加入「${s.name || s.slug}」，读到 ${results[0].n} 款商品${results[0].scanned !== results[0].n ? `（全店 ${results[0].scanned} 款里符合关键词的）` : ''}，基准已建立，明天开始算增长。\n面板：${PANEL_URL}`);
    else parts.push(`【整店监控】「${s.name || s.slug}」这次没读到商品（${results[0].status}），明天定时任务会再试。`);
  } else {
    parts.push(`【整店监控日报】${md(date)}（美西）`);
    const okShops = fresh.filter(s => okIds.has(s.id));
    const compact = okShops.length > 5;   // 店多了每家只写几行，细节去面板看
    for (const s of okShops) {
      const r = results.find(x => x.shop === s.id);
      const rep = shopReport(s, date);
      parts.push((compact ? rep.split('\n').slice(0, 5).join('\n') : rep) + `\n  （今天看了${r.full ? '全店' : '前'} ${r.scanned ?? r.n} 款${r.scanned != null && r.scanned !== r.n ? `，其中 ${r.n} 款符合关键词` : ''}，用了约 ${r.mb ?? '?'} MB 流量）`);
    }
    if (failed.length) parts.push('没采到：' + failed.map(s => { const st = results.find(r => r.shop === s.id)?.status; return `${s.name || s.slug}（${st === 'empty' ? '试了 3 次都读到 0 款' : st === 'worker_timeout' ? '采集机没按时交回' : st}）`; }).join('、'));
    if (extra) parts.push(extra);
    parts.push(`面板：${PANEL_URL}`);
    if (singleRes) parts.push(singlesReport(date, singleRes));
  }
  return parts.join('\n\n');
}

// ---------- 主机模式（多台机器分摊） ----------
const WAIT_MIN = Number(process.env.TKSHOP_WORKER_WAIT_MIN || 240);   // 自己采完后最多等采集机多久
const STALE_MIN = Number(process.env.TKSHOP_WORKER_STALE_MIN || 20); // 采集机多久没动静就算掉线，由主机接手
async function mainDaily(date, finish) {
  const node = require('./node');
  node.ensurePlan(date);
  const mark = r => node.setPlan(date, 'shop', r.shop, r.status, r);
  const shopRows = ids => ids.length ? db.prepare(`SELECT * FROM shops WHERE id IN (${ids.map(Number).join(',')}) ORDER BY id`).all() : [];
  let stopped = false;   // 自己这边因为验证码停下了
  const doMine = async () => {
    const res = await runShops(shopRows(node.planItems(date, NODE_NAME, 'shop')), date, undefined, mark);
    if (res.some(r => r.status === 'captcha_timeout')) stopped = true;
    const singles = node.planItems(date, NODE_NAME, 'single');
    if (!stopped && singles.length) {
      let sr; try { sr = await collectSingles(date, { onCaptcha: singleCaptcha, only: singles }); } catch (e) { sr = singles.map(pid => ({ pid, status: 'error', error: e.message })); }
      for (const r of sr) node.setPlan(date, 'single', r.pid, r.status, r);
    }
  };
  await doMine();
  // 等采集机交数据；哪台掉线了（STALE_MIN 分钟没联系），它没采的转给主机自己采
  const t0 = Date.now(); let tookOver = [];
  for (;;) {
    const pend = node.planRows(date).filter(p => p.status === 'pending' && p.machine !== NODE_NAME);
    if (!pend.length) break;
    const seen = new Map(db.prepare('SELECT name, last_seen FROM machines').all().map(r => [r.name, r.last_seen]));
    const dead = [...new Set(pend.map(p => p.machine))].filter(m => node.minutesAgo(seen.get(m)) > STALE_MIN);
    if (dead.length && !stopped) {
      for (const m of dead) { const n = node.reassignPending(date, m, NODE_NAME); if (n) tookOver.push(`${m} 掉线没采的 ${n} 项`); console.log(JSON.stringify({ takeover: m, items: n })); }
      await doMine();
      continue;
    }
    if ((Date.now() - t0) / 60000 > WAIT_MIN) break;
    await sleep(60000);
  }
  // 采集机遇到验证码没过（没人处理）而没采的，主机自己补采
  if (!stopped) {
    const back = node.reclaimCaptcha(date, NODE_NAME);
    if (back.length) {
      for (const [m, n] of back) { tookOver.push(`${m} 验证码没过的 ${n} 项`); console.log(JSON.stringify({ reclaim_captcha: m, items: n })); }
      await doMine();
    }
  }
  // 汇总：所有机器的结果
  const plan = node.planRows(date);
  const results = plan.filter(p => p.kind === 'shop').map(p => p.detail ? { ...p.detail, machine: p.machine } : { shop: Number(p.item), status: p.status === 'pending' ? 'worker_timeout' : p.status, machine: p.machine });
  const singleRes = plan.filter(p => p.kind === 'single').map(p => p.detail ? { ...p.detail, machine: p.machine } : { pid: p.item, status: p.status === 'pending' ? 'worker_timeout' : p.status, machine: p.machine });
  finish('done', { shops: results, singles: singleRes, multi: true });
  const byM = new Map();
  for (const p of plan) { const x = byM.get(p.machine) || { shop: 0, single: 0, left: 0 }; x[p.kind]++; if (p.status === 'pending') x.left++; byM.set(p.machine, x); }
  const extra = '分工：' + [...byM].map(([m, x]) => `${m} ${x.shop} 家店 / ${x.single} 个单品${x.left ? `（${x.left} 项没交回）` : ''}`).join('；')
    + (tookOver.length ? `\n由主机接手：${tookOver.join('、')}` : '');
  const shops = shopRows(plan.filter(p => p.kind === 'shop').map(p => p.item));
  await notify(buildMessage('daily', shops, results, singleRes.length ? singleRes : null, date, extra));
}

if (require.main === module) main().catch(async e => { console.error(e); await notify('【整店监控】任务出错：' + (e.message || e)); process.exit(1); }).then(() => process.exit(0));
module.exports = { shopReport, shopLimit, applyShopResult };
