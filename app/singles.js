'use strict';
// 单品监控：每天读一遍单独关注的商品（2026-11-24 起取代原来的 sales-tracker）。
// · 商品所在的店已在整店监控里、且当天店铺页扫到了它 → 直接用店铺页的数据，不再单独打开
// · 其余的用「电脑模式」逐个打开商品页读销量 / 价格（手机模式下 TikTok 不认鼠标拖动的验证码，电脑模式实测一次就过）
// · 遇到验证码走和整店同一套：先自动滑，过不去发飞书等人工（verification.js）
const { execFileSync } = require('child_process');
const { db, Tab, sleep, nowIso, PROXY_HTTP } = require('./lib');
const { check: checkVerification } = require('./verification');

const pdpUrl = id => `https://shop.tiktok.com/us/pdp/${id}`;
const scrapeUrl = id => `https://shop.tiktok.com/view/product/${id}?region=US&locale=en-US`;
const GAP_MIN = Number(process.env.SINGLE_GAP_MIN || 15), GAP_MAX = Number(process.env.SINGLE_GAP_MAX || 40);   // 商品之间随机间隔（秒）

// ── 链接 → 商品 ID（和原 tracker 一样：/pdp/ /view/product/ ?product_id= 以及 vt.tiktok.com 短链）
function productId(raw) {
  const s = String(raw || '');
  const m = s.match(/\/pdp\/(?:[^/?#]*\/)?(\d{15,22})/) || s.match(/\/view\/product\/(\d{15,22})/) || s.match(/[?&]product_id=(\d{15,22})/) || s.match(/\b(17\d{17})\b/);
  return m ? m[1] : null;
}
function resolveShortLink(raw) {
  try {
    return execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{url_effective}', '-L', '--max-redirs', '8', '-x', PROXY_HTTP,
      '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', '--max-time', '20', raw], { encoding: 'utf8' }).trim();
  } catch { return raw; }
}
function idFromLink(raw) {
  const s = String(raw || '').trim();
  let id = productId(s);
  if (!id && /^https?:\/\/((vt|vm)\.tiktok\.com\/|(www\.)?tiktok\.com\/t\/)/i.test(s)) id = productId(decodeURIComponent(resolveShortLink(s)));
  return id;
}

// ── 商品页里读数据（照搬原 tracker 验证过的读法）
const EXTRACT = `(() => {
  const body = document.body ? document.body.innerText : '';
  const lds = [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => { try { return JSON.parse(s.textContent); } catch { return null; } }).filter(Boolean);
  const flat = []; for (const x of lds) { if (Array.isArray(x)) flat.push(...x); else { flat.push(x); if (Array.isArray(x['@graph'])) flat.push(...x['@graph']); } }
  const p = flat.find(x => x && x['@type'] === 'Product') || null;
  const og = n => (document.querySelector('meta[property="og:' + n + '"]') || {}).content || '';
  let exactSold = null;   // 页面显示 "1.8K sold"，页面数据 product_info 里有精确的 sold_count
  try { const src = document.documentElement.innerHTML; const i = src.indexOf('"product_info":{');
    if (i >= 0) { const m = src.slice(i, i + 800).match(/"sold_count":"?(\\d+)/); if (m) exactSold = m[1]; } } catch (e) {}
  let priceText = '';     // 标题上方那一行售价：去掉划线原价；可能是单价，也可能是区间
  const h1 = document.querySelector('h1');
  if (h1) {
    let el = h1;
    for (let i = 0; i < 6 && el; i++) { el = el.parentElement; if (el && /\\$/.test(el.innerText)) break; }
    if (el) {
      const isStruck = n => { for (let x = n.parentElement; x && x !== el.parentElement; x = x.parentElement) { if ((getComputedStyle(x).textDecorationLine || '').includes('line-through') || /^(DEL|S)$/.test(x.tagName)) return true; } return false; };
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let before = '', all = '';
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (isStruck(n)) continue;
        all += n.textContent + ' ';
        if (!h1.contains(n) && (h1.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_PRECEDING)) before += n.textContent + ' ';
      }
      priceText = /\\$/.test(before) ? before : all.slice(0, 200);
    }
  }
  return JSON.stringify({ url: location.href, title: document.title, body: body.slice(0, 20000), product: p,
    og_title: og('title'), og_image: og('image'), price_text: priceText, exact_sold: exactSold });
})()`;

function parseSold(text) {
  const m = String(text || '').match(/([\d][\d,.]*)\s*([KMB])?\+?\s+sold/i);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1));
}

function parsePage(raw) {
  const body = raw.body || '';
  const p = raw.product || {};
  const offers = Array.isArray(p.offers) ? p.offers[0] : (p.offers || {});
  let sold = parseSold(body);
  const exact = raw.exact_sold != null ? Number(raw.exact_sold) : null;   // 精确数和显示的约数差太多（>15%）就不信它
  if (Number.isFinite(exact) && (sold == null || Math.abs(exact - sold) <= Math.max(sold * 0.15, 10))) sold = exact;
  const priceM = body.match(/\$\s*([\d,]+(?:\.\d+)?)/);
  const brand = typeof p.brand === 'string' ? p.brand : (p.brand && p.brand.name) || '';
  const shopM = body.match(/(?:^|\n)\s*Sold by\s*\n?\s*([^\n]{2,60})/i) || body.match(/(?:^|\n)\s*Visit (?:shop|store)\s*\n?\s*([^\n]{2,60})/i);
  const pt = String(raw.price_text || '').replace(/\s+/g, '');
  const pm = [...pt.matchAll(/\$([\d,]+(?:\.\d+)?)/g)].map(m => Number(m[1].replace(/,/g, ''))).filter(Number.isFinite);
  let minPrice = null, maxPrice = null;
  if (pm.length >= 2 && /\$[\d,.]+[-–~]\$?[\d,.]+/.test(pt)) { minPrice = Math.min(pm[0], pm[1]); maxPrice = Math.max(pm[0], pm[1]); }
  else if (pm.length) { minPrice = maxPrice = pm[0]; }
  else { minPrice = Number(offers.lowPrice || offers.price) || (priceM ? Number(priceM[1].replace(/,/g, '')) : null); maxPrice = Number(offers.highPrice) || minPrice; }
  const status = sold != null ? 'ok'
    : /^chrome-error:/.test(raw.url || '') || /ERR_(PROXY|TUNNEL|CONNECTION|TIMED_OUT|NAME_NOT_RESOLVED)/.test(body) ? 'proxy_error'
    : /not currently available in your country or region|product (is )?(no longer|not) available|has been removed/i.test(body) ? 'unavailable'
    : 'no_sold_text';
  return {
    status, sold, price_min: minPrice, price_max: maxPrice,
    title: p.name || raw.og_title || (raw.title || '').replace(/\s*[-|]\s*TikTok Shop.*$/i, '').trim() || '',
    image: (Array.isArray(p.image) ? p.image[0] : p.image) || raw.og_image || '',
    shop_name: (shopM && shopM[1].trim()) || brand || '',
    rating: Number(p.aggregateRating && p.aggregateRating.ratingValue) || null,
  };
}

// ── 打开一个商品页读数据（电脑模式；遇到验证码先自动滑，过不去按 onCaptcha 等人工）
async function readOne(tab, pid, onCaptcha) {
  await tab.navigate(scrapeUrl(pid));
  let raw = null;
  for (let i = 0; i < 10; i++) {   // 最多等约 25 秒，等页面出现销量和价格
    await sleep(i === 0 ? 6000 : 2000);
    raw = JSON.parse(await tab.eval(EXTRACT));
    if (/\bsold\b/i.test(raw.body) && /\$\s*\d/.test(raw.body)) break;
    if (/^chrome-error:/.test(raw.url || '')) break;
    if (i >= 1 && /verify to continue|drag the (slider|puzzle)|security check/i.test(raw.body + raw.title)) {
      await checkVerification(tab, onCaptcha, '单品 ' + pid);   // 过了验证会自动继续读；超时抛 CAPTCHA_TIMEOUT
    }
  }
  if (!/^chrome-error:/.test(raw.url || '')) {   // 像真人一样往下滚几下再离开
    const steps = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < steps; i++) {
      await tab.send('Runtime.evaluate', { expression: `window.scrollBy({top:${250 + Math.floor(Math.random() * 450)},behavior:'smooth'})` }).catch(() => {});
      await sleep(1200 + Math.random() * 2500);
    }
    raw = JSON.parse(await tab.eval(EXTRACT));
  }
  return parsePage(raw);
}

function save(pid, r, date, metaOnly) {
  const now = nowIso();
  const ex = db.prepare('SELECT shop_id, last_seen FROM products WHERE product_id=?').get(pid);
  db.prepare(`INSERT INTO products(product_id, shop_id, title, url, image, rating, categories, first_seen, last_seen) VALUES(?,?,?,?,?,?,'[]',?,?)
    ON CONFLICT(product_id) DO UPDATE SET title=COALESCE(NULLIF(excluded.title,''), title), image=CASE WHEN excluded.image<>'' THEN excluded.image ELSE image END,
      rating=COALESCE(excluded.rating, rating), last_seen=excluded.last_seen`)
    .run(pid, ex ? ex.shop_id : 0, r.title || '', pdpUrl(pid), r.image || '', r.rating, date, metaOnly && ex ? ex.last_seen : date);
  // 临时读（加商品、补资料）只补标题/图片/店名，不记当天销量：美西这一天还没过完，记下来会把昨天/今天的增长算错。
  // 每天的销量只在定时任务（美西 00:30）里记，和整店同一个时间点。
  if (!metaOnly) db.prepare(`INSERT INTO snaps(product_id, date, sold, sold_text, price_min, price_max) VALUES(?,?,?,?,?,?)
    ON CONFLICT(product_id, date) DO UPDATE SET sold=excluded.sold, price_min=COALESCE(excluded.price_min, price_min), price_max=COALESCE(excluded.price_max, price_max)`)
    .run(pid, date, r.sold, r.sold != null ? String(r.sold) : null, r.price_min, r.price_max);
  db.prepare('UPDATE singles SET shop_name=COALESCE(NULLIF(?,\'\'), shop_name), last_status=?, last_crawl_at=? WHERE product_id=?').run(r.shop_name || '', r.status, now, pid);
}

// 采集机交上来的单品结果写进数据库（和本机读到的一样处理）
function applySingleResult(pid, r, date) {
  if (r && r.sold != null) save(pid, r, date, false);
  else db.prepare('UPDATE singles SET last_status=?, last_crawl_at=? WHERE product_id=?').run((r && r.status) || 'error', nowIso(), pid);
}
// 当天店铺页已经读到了（不用再单独打开商品页）
function gotFromShop(pid, date) {
  const got = db.prepare('SELECT sold FROM snaps WHERE product_id=? AND date=? AND sold IS NOT NULL').get(pid, date);
  return got && db.prepare('SELECT shop_id FROM products WHERE product_id=? AND shop_id>0').get(pid) ? got.sold : null;
}

/**
 * 读一遍单品。opts.only = [pid] 只读这些（刚加进来的）；opts.force = 店铺页当天扫到了也照样打开商品页；
 * opts.metaOnly = 临时读，只补资料不记销量。
 * 返回 [{pid, status, sold, from:'shop'|'page'}]；遇到验证码超时就停下，剩下的标 skipped_captcha。
 */
async function collectSingles(date, { onCaptcha, only, force, metaOnly } = {}) {
  const list = db.prepare('SELECT product_id FROM singles WHERE active=1 ORDER BY added_at').all().map(r => r.product_id)
    .filter(pid => !only || only.includes(pid));
  const results = [];
  const todo = [];
  for (const pid of list) {
    const got = !force && !metaOnly && db.prepare('SELECT sold FROM snaps WHERE product_id=? AND date=? AND sold IS NOT NULL').get(pid, date);
    const inShop = got && db.prepare('SELECT shop_id FROM products WHERE product_id=? AND shop_id>0').get(pid);
    if (got && inShop) {   // 整店扫描当天已经读到了
      db.prepare('UPDATE singles SET last_status=?, last_crawl_at=? WHERE product_id=?').run('ok', nowIso(), pid);
      results.push({ pid, status: 'ok', sold: got.sold, from: 'shop' });
    } else todo.push(pid);
  }
  if (!todo.length) return results;
  const tab = await Tab.open();   // 电脑模式：不做手机模拟
  let keepTab = false;
  try {
    for (let i = 0; i < todo.length; i++) {
      const pid = todo[i];
      if (i > 0) await sleep((GAP_MIN + Math.random() * (GAP_MAX - GAP_MIN)) * 1000);
      try {
        const r = await readOne(tab, pid, onCaptcha);
        if (r.sold != null) save(pid, r, date, metaOnly);
        else db.prepare('UPDATE singles SET last_status=?, last_crawl_at=? WHERE product_id=?').run(r.status, nowIso(), pid);
        results.push({ pid, status: r.status, sold: r.sold, from: 'page' });
      } catch (e) {
        if (e.code === 'CAPTCHA_TIMEOUT') {   // 没人处理验证码：剩下的今天先不读，验证页留在 VNC 里
          keepTab = true;
          db.prepare('UPDATE singles SET last_status=? WHERE product_id=?').run('captcha_timeout', pid);
          results.push({ pid, status: 'captcha_timeout' });
          for (const rest of todo.slice(i + 1)) results.push({ pid: rest, status: 'skipped_captcha' });
          break;
        }
        db.prepare('UPDATE singles SET last_status=?, last_crawl_at=? WHERE product_id=?').run('error', nowIso(), pid);
        results.push({ pid, status: 'error', error: String(e.message).slice(0, 200) });
      }
    }
  } finally {
    if (!keepTab) await tab.close();
  }
  return results;
}

/** 加单品：返回 {added:[pid], existed:[pid], bad:[link]}。只记下来，读数据由调用方安排（cli 会在后台马上读一次） */
function addSingles(links) {
  const out = { added: [], existed: [], bad: [] };
  for (const link of links) {
    const pid = idFromLink(link);
    if (!pid) { out.bad.push(link); continue; }
    const ex = db.prepare('SELECT active FROM singles WHERE product_id=?').get(pid);
    if (ex && ex.active) { out.existed.push(pid); continue; }
    if (ex) db.prepare('UPDATE singles SET active=1 WHERE product_id=?').run(pid);
    else db.prepare('INSERT INTO singles(product_id, added_at, active) VALUES(?,?,1)').run(pid, nowIso());
    out.added.push(pid);
  }
  return out;
}

module.exports = { readOne, applySingleResult, gotFromShop, collectSingles, addSingles, idFromLink, productId, pdpUrl, scrapeUrl, parsePage, EXTRACT };
