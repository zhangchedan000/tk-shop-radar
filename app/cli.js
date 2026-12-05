#!/usr/bin/env node
'use strict';
// 飞书机器人（Hermes）调用的命令。和原来的 sales-tracker/tracker.js 互不相干。
//   node cli.js add <链接> [...] [--limit 100] [--keywords "hoodie,jogger set"]
//        加入整店监控（后台建立基准，完成后飞书通知）。已在监控里的店，带了选项就只更新设置
//        --limit N      每天只记录店铺页前 N 个（按销量排）；0 = 每天全店
//        --keywords ..  只记录标题含这些英文词的商品；只给关键词不给 --limit 时，每天滑完全店再筛
//        --mine         这是我自己的店：面板「我的店铺」单独一页，不算进竞品合计
//   node cli.js list                               列出整店监控的店铺
//   node cli.js set <店铺id或名字> key=value ...    改某家店的设置
//        daily_limit=100  keywords=hoodie,set（keywords= 留空表示不筛选）  focus=growth,new,price  threshold=50
//   node cli.js pause|resume|remove <店铺id或名字>
//   node cli.js single add <商品链接> [...]     加入单品监控（后台马上读一次，完成后飞书通知）
//   node cli.js single list                     列出单品监控
//   node cli.js single remove <商品ID或链接>     停止监控这个单品（历史数据保留）
//   node cli.js sheet add <商品链接或ID> [...]  写进飞书价格表「计算公式 → 美国」（图片/标题/链接/售价$；已在表里的跳过）
const path = require('path');
const { spawn } = require('child_process');
const { db, shopSettings, parseKeywords, nowIso, PANEL_URL } = require('./lib');
const { resolveStore } = require('./crawl');
const { addSingles, idFromLink } = require('./singles');

function singleCmd(sub, args) {
  if (sub === 'add') {
    const r = addSingles(args);
    const lines = [];
    if (r.added.length) {
      lines.push(`+ 已加入单品监控 ${r.added.length} 个：${r.added.join('、')}。正在后台读取，完成后飞书通知`);
      spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'job.js'), 'singles', ...r.added], { detached: true, stdio: 'ignore' }).unref();
    }
    if (r.existed.length) lines.push(`= 已经在单品监控里：${r.existed.join('、')}`);
    if (r.bad.length) lines.push(`× 认不出商品 ID：${r.bad.join(' ')}`);
    return console.log(lines.join('\n') || '没有给链接');
  }
  if (sub === 'list') {
    const rows = db.prepare(`SELECT s.*, p.title, (SELECT sold FROM snaps WHERE product_id=s.product_id AND sold IS NOT NULL ORDER BY date DESC LIMIT 1) sold
      FROM singles s LEFT JOIN products p USING(product_id) WHERE s.active=1 ORDER BY s.added_at`).all();
    if (!rows.length) return console.log('单品监控里还没有商品');
    rows.forEach((r, i) => console.log(`${i + 1}. ${r.product_id}  ${(r.title || '（还没读到标题）').slice(0, 50)}  ${r.shop_name || ''}  累计 ${r.sold ?? '—'}  上次 ${r.last_status || '未读取'}`));
    return console.log(`共 ${rows.length} 个  面板：${PANEL_URL}#singles`);
  }
  if (sub === 'remove') {
    const ids = args.map(a => /^\d{15,22}$/.test(a) ? a : idFromLink(a)).filter(Boolean);
    for (const id of ids) db.prepare('UPDATE singles SET active=0 WHERE product_id=?').run(id);
    return console.log(ids.length ? `已停止监控 ${ids.length} 个单品（历史数据保留，重新 add 即可恢复）` : '没认出商品 ID');
  }
  console.log('用法: single add <链接> [...] | single list | single remove <商品ID或链接>');
}

async function sheetCmd(sub, args) {
  if (sub !== 'add' || !args.length) return console.log('用法: sheet add <商品链接或商品ID> [...]   把商品写进飞书价格表「计算公式 → 美国」');
  const { addToSheet, SHEET_URL } = require('./pricesheet');
  const pids = [], bad = [];
  for (const a of args) { const id = /^\d{15,22}$/.test(a) ? a : idFromLink(a); if (id) pids.push(id); else bad.push(a); }
  const res = pids.length ? await addToSheet(pids) : [];
  const lines = [];
  const added = res.filter(r => r.status === 'added'), existed = res.filter(r => r.status === 'existed');
  if (added.length) lines.push(`+ 已写进价格表 ${added.length} 个：\n` + added.map(r => `· ${r.title.slice(0, 50)}  售价 ${r.price != null ? '$' + r.price : '（面板里没有价格）'}${r.note ? '  ⚠ ' + r.note : ''}`).join('\n'));
  if (existed.length) lines.push(`= 已经在价格表里（没动）：` + existed.map(r => r.title.slice(0, 30)).join('、'));
  for (const r of res.filter(r => r.status === 'unknown')) lines.push(`× ${r.pid}：面板里没有这个商品（不在整店监控的店里，可以先 single add 加进单品监控，读到后再写）`);
  for (const r of res.filter(r => r.status === 'error')) lines.push(`× ${r.title || r.pid}：${r.note}`);
  if (bad.length) lines.push('× 认不出商品 ID：' + bad.join(' '));
  if (res.length) lines.push('价格表：' + SHEET_URL);
  console.log(lines.join('\n') || '没有给链接');
}

function findShop(key) {
  const all = db.prepare('SELECT * FROM shops').all();
  return all.find(s => String(s.id) === String(key)) || all.find(s => [s.name, s.slug, s.seller_id].some(v => v && v.toLowerCase() === String(key).toLowerCase()))
    || all.find(s => (s.name || s.slug || '').toLowerCase().includes(String(key).toLowerCase()));
}
const label = s => `#${s.id} ${s.name || s.slug}`;
const describe = st => `每天${st.daily_limit ? `前 ${st.daily_limit} 个` : '全店'}${st.keywords.length ? `，只看标题含 ${st.keywords.join(' / ')} 的` : ''}`;

// 把 --limit / --keywords 应用到设置上
function applyOpts(st, opt) {
  if (opt.keywords != null) {
    st.keywords = parseKeywords(opt.keywords);
    if (st.keywords.length && opt.limit == null) st.daily_limit = 0;   // 关键词商品可能排在任何位置 → 全店再筛
  }
  if (opt.limit != null) st.daily_limit = Math.max(0, Math.floor(Number(opt.limit) || 0));
  return st;
}

async function add(args) {
  const urls = [], opt = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--limit') opt.limit = args[++i];
    else if (args[i] === '--keywords') opt.keywords = args[++i];
    else if (args[i] === '--mine') opt.mine = true;
    else urls.push(args[i]);
  }
  const out = [];
  for (const u of urls) {
    const st = await resolveStore(u);
    if (!st) { out.push(`× 没找到店铺：${u}（链接打不开或遇到验证码）`); continue; }
    const ex = db.prepare('SELECT * FROM shops WHERE seller_id=?').get(st.seller_id);
    if (ex) {
      const s2 = applyOpts(shopSettings(ex), opt);
      db.prepare('UPDATE shops SET active=1, settings=? WHERE id=?').run(JSON.stringify(s2), ex.id);
      if (opt.mine) db.prepare('UPDATE shops SET mine=1 WHERE id=?').run(ex.id);
      out.push(`= 已经在整店监控里：${label(ex)}${ex.active ? '' : '（已重新启用）'}${opt.limit != null || opt.keywords != null ? `，设置已更新：${describe(s2)}` : ''}`);
      continue;
    }
    const s2 = applyOpts(shopSettings({ settings: '{}' }), opt);
    const r = db.prepare(`INSERT INTO shops(seller_id, slug, name, url, created_at, settings) VALUES(?,?,?,?,?,?)`)
      .run(st.seller_id, st.slug, st.slug, st.url, nowIso(), JSON.stringify(s2));
    const id = Number(r.lastInsertRowid);
    if (opt.mine) db.prepare('UPDATE shops SET mine=1 WHERE id=?').run(id);
    out.push(`+ 已加入${opt.mine ? '「我的店铺」' : ''}：#${id} ${st.slug}（${describe(s2)}）。正在后台读取全店商品，完成后会单独通知`);
    spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'job.js'), 'shop', String(id)], { detached: true, stdio: 'ignore' }).unref();
  }
  console.log(out.join('\n'));
}

function list() {
  const rows = db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM products p WHERE p.shop_id=s.id) n FROM shops s ORDER BY s.id`).all();
  if (!rows.length) return console.log('整店监控里还没有店铺');
  for (const s of rows) {
    const st = shopSettings(s);
    console.log(`${label(s)}  ${s.active ? '监控中' : '已暂停'}  已记录商品 ${s.n}  上次 ${s.last_status || '未采集'}${s.last_crawl_at ? ' ' + s.last_crawl_at.slice(0, 16) : ''}`
      + `\n   ${describe(st)}  关注:${st.focus.join(',')}  单品提醒门槛:${st.threshold}/天`);
  }
  console.log(`面板：${PANEL_URL}`);
}

function set(key, kvs) {
  const s = findShop(key); if (!s) return console.log('找不到店铺：' + key);
  const st = shopSettings(s);
  const opt = {};
  for (const kv of kvs) {
    const [k, ...rest] = kv.split('='); const v = rest.join('=');
    if (k === 'scope') st.scope = v === 'categories' ? 'categories' : 'all';
    else if (k === 'categories') { st.categories = v.split(/[,，]/).map(x => x.trim()).filter(Boolean); if (st.categories.length) st.scope = 'categories'; }
    else if (k === 'focus') st.focus = v.split(/[,，]/).map(x => x.trim()).filter(x => ['growth', 'new', 'price'].includes(x));
    else if (k === 'threshold') st.threshold = Math.max(0, Number(v) || 0);
    else if (k === 'daily_limit' || k === 'limit') opt.limit = v;
    else if (k === 'keywords') opt.keywords = v;
    else return console.log('不认识的设置：' + k);
  }
  applyOpts(st, opt);
  db.prepare('UPDATE shops SET settings=? WHERE id=?').run(JSON.stringify(st), s.id);
  console.log(`已更新 ${label(s)}：${describe(st)}`);
}

(async () => {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'add') await add(args);
  else if (cmd === 'list') list();
  else if (cmd === 'set') set(args[0], args.slice(1));
  else if (cmd === 'single') singleCmd(args[0], args.slice(1));
  else if (cmd === 'sheet') await sheetCmd(args[0], args.slice(1));
  else if (['pause', 'resume', 'remove'].includes(cmd)) {
    const s = findShop(args[0]); if (!s) { console.log('找不到店铺：' + args[0]); process.exit(0); }
    if (cmd === 'remove') {
      db.exec('BEGIN IMMEDIATE');
      // 单品监控里的商品保留历史数据，只把它们挂回「不在整店里」（shop_id=0）
      db.prepare('DELETE FROM snaps WHERE product_id IN (SELECT product_id FROM products WHERE shop_id=? AND product_id NOT IN (SELECT product_id FROM singles))').run(s.id);
      db.prepare('DELETE FROM products WHERE shop_id=? AND product_id NOT IN (SELECT product_id FROM singles)').run(s.id);
      db.prepare('UPDATE products SET shop_id=0 WHERE shop_id=?').run(s.id);
      db.prepare('DELETE FROM shop_snaps WHERE shop_id=?').run(s.id);
      db.prepare('DELETE FROM shops WHERE id=?').run(s.id);
      db.exec('COMMIT');
      console.log(`已删除 ${label(s)} 及其全部数据`);
    } else {
      db.prepare('UPDATE shops SET active=? WHERE id=?').run(cmd === 'resume' ? 1 : 0, s.id);
      console.log(`${label(s)} 已${cmd === 'resume' ? '恢复' : '暂停'}监控`);
    }
  } else console.log('用法: add <链接> [--limit N] [--keywords "a,b"] | list | set <店铺> key=value | pause|resume|remove <店铺> | single add|list|remove | sheet add <商品链接>');
  process.exit(0);
})();
