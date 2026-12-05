'use strict';
// 把商品写进飞书价格表「计算公式 → 美国」。只填面板上看得到的四样：产品图片 / 产品标题 / 数据平台链接 / 售价$，
// 另外实重默认填 0.3 kg（店铺页看不到重量，你按实际改）、折扣留空（表格这列自带默认值 0.5，写完清掉）；
// 其他列（货值、采购链接…）都不碰，留给你自己填；平台佣金、达人佣金、人工包材在表里是整列公式，新行自动有。
// 同一个商品（按数据平台链接里的商品 ID 认）已经在表里就跳过，不覆盖你改过的价格。
// 图片做法和原来的单品记录一样：下载原图（webp 也原样）→ 传到多维表格附件 → 填 file_token。
const fs = require('fs');
const { db, cfg } = require('./lib');

const APP = cfg('FEISHU_SHEET_APP_TOKEN', 'LWjubYcODaTCw6s4chGcInLInHe');      // 计算公式（wiki UAlEw1RWWik426kcYv1ccUcXnue）
const TABLE = cfg('FEISHU_SHEET_TABLE_ID', 'tblo5XFxaoGN7wJU');                // 美国
const SHEET_URL = cfg('FEISHU_SHEET_URL', 'https://ncnp7vjzvzv5.feishu.cn/wiki/UAlEw1RWWik426kcYv1ccUcXnue?table=' + TABLE);
const ENV = cfg('FEISHU_SHEET_ENV_FILE', '/opt/tk-radar/config/feishu-thumbnail.env');   // 有这张表编辑权限的飞书应用（tk-radar 主应用）
const API = 'https://open.feishu.cn/open-apis';
const F = { image: '产品图片', title: '产品标题', link: '数据平台链接', price: '售价$', weight: '实重/kg', discount: '折扣' };
const DEFAULT_WEIGHT = 0.3;   // kg

function creds() {
  // 优先用配置文件里的 FEISHU_SHEET_APP_ID / SECRET；没填就读原来 tk-radar 的飞书配置文件
  if (process.env.FEISHU_SHEET_APP_ID && process.env.FEISHU_SHEET_APP_SECRET) return { app_id: process.env.FEISHU_SHEET_APP_ID, app_secret: process.env.FEISHU_SHEET_APP_SECRET };
  const env = {};
  for (const l of fs.readFileSync(ENV, 'utf8').split('\n')) {
    const i = l.indexOf('=');
    if (i > 0 && !l.startsWith('#')) env[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return { app_id: env.FEISHU_MAIN_APP_ID, app_secret: env.FEISHU_MAIN_APP_SECRET };
}
let tok = null;
async function token() {
  if (tok && tok.exp > Date.now()) return tok.t;
  const r = await (await fetch(API + '/auth/v3/tenant_access_token/internal', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(creds()), signal: AbortSignal.timeout(15000) })).json();
  if (r.code !== 0) throw new Error('飞书登录失败 ' + r.code + ' ' + r.msg);
  tok = { t: r.tenant_access_token, exp: Date.now() + (r.expire - 300) * 1000 };
  return tok.t;
}
async function api(method, path, body) {
  const r = await fetch(API + path, {
    method, headers: { authorization: 'Bearer ' + await token(), 'content-type': 'application/json; charset=utf-8' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({ code: -1, msg: 'HTTP ' + r.status }));
  if (j.code !== 0) throw new Error(`飞书接口出错 ${j.code} ${j.msg}`);
  return j.data;
}

// 表里没有「产品标题」列就加一列（文本）
async function ensureTitleField() {
  const d = await api('GET', `/bitable/v1/apps/${APP}/tables/${TABLE}/fields?page_size=100`);
  if (!(d.items || []).some(f => f.field_name === F.title))
    await api('POST', `/bitable/v1/apps/${APP}/tables/${TABLE}/fields`, { field_name: F.title, type: 1 });
}

// 表里已有的商品：商品 ID → record_id（从数据平台链接里认）
async function existing() {
  const map = new Map();
  let pt = '';
  for (;;) {
    const d = await api('GET', `/bitable/v1/apps/${APP}/tables/${TABLE}/records?page_size=500${pt ? '&page_token=' + pt : ''}`);
    for (const r of d.items || []) {
      const v = r.fields[F.link];
      const s = typeof v === 'string' ? v : v ? (v.link || v.text || '') : '';
      const m = s.match(/(\d{15,22})/);
      if (m) map.set(m[1], r.record_id);
    }
    if (!d.has_more) break;
    pt = d.page_token;
  }
  return map;
}

async function uploadImage(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error('图片下载失败 HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('图片是空的');
  const ct = (res.headers.get('content-type') || 'image/webp').split(';')[0];
  const name = 'product.' + ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }[ct] || 'webp');
  const fd = new FormData();
  fd.append('file_name', name); fd.append('parent_type', 'bitable_image'); fd.append('parent_node', APP); fd.append('size', String(buf.length));
  fd.append('file', new Blob([buf], { type: ct }), name);
  const j = await (await fetch(API + '/drive/v1/medias/upload_all', {
    method: 'POST', headers: { authorization: 'Bearer ' + await token() }, body: fd, signal: AbortSignal.timeout(60000) })).json();
  if (j.code !== 0) throw new Error(`图片上传失败 ${j.code} ${j.msg}`);
  return j.data.file_token;
}

const cleanTitle = t => String(t || '').replace(/^(\s*【[^】]*】\s*)+/, '').replace(/\s+/g, ' ').trim();

function productInfo(pid) {
  const p = db.prepare('SELECT product_id, title, image, url FROM products WHERE product_id=?').get(pid);
  if (!p) return null;
  const s = db.prepare('SELECT price_min FROM snaps WHERE product_id=? AND price_min IS NOT NULL ORDER BY date DESC LIMIT 1').get(pid);
  return { pid, title: cleanTitle(p.title), image: p.image || '', url: p.url || `https://shop.tiktok.com/us/pdp/${pid}`, price: s ? s.price_min : null };
}

// 同一时间只跑一批，防止两次点击同时写出重复行
let chain = Promise.resolve();
function addToSheet(pids) {
  const run = chain.then(() => addNow(pids));
  chain = run.catch(() => {});
  return run;
}
async function addNow(pids) {
  await ensureTitleField();
  const have = await existing();
  const out = [];
  for (const pid of [...new Set(pids.map(String))]) {
    const info = productInfo(pid);
    if (!info) { out.push({ pid, status: 'unknown', note: '面板里没有这个商品' }); continue; }
    if (have.has(pid)) { out.push({ pid, status: 'existed', title: info.title }); continue; }
    const fields = { [F.title]: info.title, [F.link]: { link: info.url, text: info.url }, [F.weight]: DEFAULT_WEIGHT };
    if (info.price != null) fields[F.price] = info.price;
    let note = '';
    if (info.image) {
      try { fields[F.image] = [{ file_token: await uploadImage(info.image) }]; }
      catch (e) { note = String(e.message).slice(0, 120); }
    } else note = '面板里没有图片';
    try {
      const d = await api('POST', `/bitable/v1/apps/${APP}/tables/${TABLE}/records`, { fields });
      have.set(pid, d.record.record_id);
      // 表格给新行带默认折扣（新建时接口返回里看不到），一律清掉
      await api('PUT', `/bitable/v1/apps/${APP}/tables/${TABLE}/records/${d.record.record_id}`, { fields: { [F.discount]: null } }).catch(e => { note = (note ? note + '；' : '') + '折扣没清掉：' + String(e.message).slice(0, 60); });
      out.push({ pid, status: 'added', title: info.title, price: info.price, ...(note ? { note } : {}) });
    } catch (e) { out.push({ pid, status: 'error', title: info.title, note: String(e.message).slice(0, 160) }); }
  }
  return out;
}

module.exports = { addToSheet, SHEET_URL, cleanTitle };
