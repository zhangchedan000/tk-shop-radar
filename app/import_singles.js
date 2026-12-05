#!/usr/bin/env node
'use strict';
// 一次性：把原来的 sales-tracker（单品记录）的商品和每日销量导进整店数据库的「单品监控」。
//   node import_singles.js            导入（可重复运行：已有的不重复、不覆盖整店扫描的数据）
// 日期换算：tracker 的 history 按「运行那天」记（美西 0:30 跑），整店按 dataDate（中午前算前一天）记 → tracker 的日期减一天
const fs = require('fs');
const { db, nowIso } = require('./lib');

const T = '/opt/tk-radar/data/sales-tracker';
const watch = JSON.parse(fs.readFileSync(`${T}/watchlist.json`, 'utf8'));   // { pid: 加入时间 }
const hist = JSON.parse(fs.readFileSync(`${T}/history.json`, 'utf8'));      // { pid: { 日期: 累计销量 } }
const prevDay = d => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); };

const pids = [...new Set([...Object.keys(watch), ...Object.keys(hist)])].filter(p => /^\d{15,22}$/.test(p));
let added = 0, snapsIn = 0, prodsIn = 0;
db.exec('BEGIN');
try {
  for (const pid of pids) {
    const at = typeof watch[pid] === 'string' ? watch[pid] : nowIso();
    added += db.prepare('INSERT OR IGNORE INTO singles(product_id, added_at, active, note) VALUES(?,?,1,?)').run(pid, at, '从原单品记录导入').changes;
    const days = Object.keys(hist[pid] || {}).sort();
    const first = days.length ? prevDay(days[0]) : at.slice(0, 10), last = days.length ? prevDay(days[days.length - 1]) : first;
    prodsIn += db.prepare(`INSERT OR IGNORE INTO products(product_id, shop_id, title, url, image, categories, first_seen, last_seen) VALUES(?,0,'',?,'','[]',?,?)`)
      .run(pid, `https://shop.tiktok.com/us/pdp/${pid}`, first, last).changes;
    for (const d of days) {
      const sold = Number(hist[pid][d]);
      if (!Number.isFinite(sold)) continue;
      snapsIn += db.prepare('INSERT OR IGNORE INTO snaps(product_id, date, sold, sold_text) VALUES(?,?,?,?)').run(pid, prevDay(d), sold, String(sold)).changes;
    }
  }
  db.exec('COMMIT');
} catch (e) { db.exec('ROLLBACK'); throw e; }
console.log(`单品 ${pids.length} 个：新加入 ${added}，新建商品记录 ${prodsIn}，导入每日销量 ${snapsIn} 条（整店已有的那天不覆盖）`);
