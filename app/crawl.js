'use strict';
// 读店铺页：一家店每天只打开 1 个店铺页，在页面里切换分类和价格排序，把能看到的商品凑齐。
// 手机页面与桌面入口共用验证处理：先自动验证，失败等待人工，通过后继续。
const { Tab, sleep, parseSold, notify, VNC_URL } = require('./lib');
const { STATE, state, waitCaptcha, check: checkVerification } = require('./verification');

const CARDS = `(() => {
  const out = new Map();
  for (const a of document.querySelectorAll('a[href*="/pdp/"],a[href*="/view/product/"]')) {
    const url = a.href.split('?')[0];
    const id = (url.match(/\\/(\\d{15,})(?:\\/|$)/) || [])[1];
    if (!id || out.has(id)) continue;
    let c = a; for (let i = 0; i < 4 && c.parentElement; i++) c = c.parentElement;
    // 卡片里可能叠着活动角标图（如黑五），取显示面积最大的那张当商品图
    const imgs = [...new Set([...a.querySelectorAll('img'), ...c.querySelectorAll('img')])]
      .map(i => { const r = i.getBoundingClientRect(); return { src: i.currentSrc || i.src || '', area: r.width * r.height }; })
      .filter(i => /^https?:/.test(i.src)).sort((x, y) => y.area - x.area);
    out.set(id, { id, url, title: (a.innerText || '').trim().split('\\n')[0].slice(0, 300),
      text: (c.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean).join(' | ').slice(0, 600),
      img: imgs.length ? imgs[0].src : '', imgs: imgs.slice(0, 4).map(i => i.src) });
  }
  return JSON.stringify([...out.values()]);
})()`;

const HEADER = `(() => {
  const lines = document.body.innerText.split('\\n').map(s => s.trim()).filter(Boolean);
  const after = k => { const i = lines.findIndex((l, j) => l === k && j > 0); return i > 0 ? lines[i - 1] : null; };
  const name = document.title.replace(/\\s*-\\s*TikTok Shop\\s*$/i, '').trim();
  // 店铺头像：页面顶部那张小方图（优先 alt 是店铺名的）
  const imgs = [...document.querySelectorAll('img')].map(i => ({ i, r: i.getBoundingClientRect(), src: i.currentSrc || i.src || '' }))
    .filter(x => /^https?:/.test(x.src) && x.r.top + scrollY < 500 && x.r.width >= 24 && x.r.width <= 160 && Math.abs(x.r.width - x.r.height) < 6);
  // 2026-12-06：浏览器登录了 TikTok 账号时，页面左上角是「登录者自己的头像」（没设头像就是默认灰色小人），不能当店铺头像。
  // 优先用 alt 写着「… shop logo」的店铺 Logo，其次 alt 是店铺名的，再其次电商图床上的小方图；默认头像一律不要。
  const isDefault = s => /1594805258216454/.test(s);
  const alt = x => (x.i.alt || '').trim();
  const av = imgs.find(x => /shop logo$/i.test(alt(x)))
    || imgs.find(x => alt(x).toLowerCase() === name.toLowerCase() && !isDefault(x.src))
    || imgs.find(x => /oec/.test(x.src) && x.r.width < 100)
    || null;
  return JSON.stringify({ name, avatar: av ? av.src : '',
    sold: after('Sold'), followers: after('Follower') || after('Followers') });
})()`;

// 店铺页的筛选面板：分类是多选框（label.checkboxOption-*，子类目在 childCategories 里），点 Show results 生效；
// 排序 Sort by 选完直接生效。
const H = `const sleep = ms => new Promise(r => setTimeout(r, ms));
  const vis = e => !!e && e.getClientRects().length > 0;
  const leaf = t => [...document.querySelectorAll('body *')].filter(e => e.children.length === 0 && (e.innerText || '').trim() === t && vis(e)).pop();
  const openPanel = async () => { if (vis(leaf('Show results'))) return true;
    const c = [...document.querySelectorAll('body *')].filter(e => e.children.length < 3 && (e.innerText || '').trim() === 'Categories' && vis(e));
    if (!c.length) return false; c[c.length - 1].click(); await sleep(1500); return vis(leaf('Show results')); };
  const catLabels = () => [...document.querySelectorAll('[class*=childCategories] label[class*=checkboxOption]')].filter(vis);
  const clearCats = async () => { for (const l of catLabels()) if (l.querySelector('input')?.checked) { l.click(); await sleep(300); } };`;
const LIST_CATS = `(async () => { ${H}
  if (!(await openPanel())) return '[]';
  return JSON.stringify([...new Set(catLabels().map(l => l.innerText.trim()).filter(Boolean))]); })()`;
const PICK_CAT = cat => `(async () => { ${H}
  if (!(await openPanel())) return false;
  await clearCats();
  if (${JSON.stringify(cat)}) { const l = catLabels().find(l => l.innerText.trim() === ${JSON.stringify(cat)}); if (!l) return false; l.click(); await sleep(500); }
  const s = leaf('Show results'); if (!s) return false; s.click(); return true; })()`;
const PICK_SORT = sort => `(async () => { ${H}
  const sb = [...document.querySelectorAll('body *')].find(e => e.children.length < 3 && /^(Sort by|Best sellers|Price: (Low-High|High-Low))$/.test((e.innerText || '').trim()) && vis(e));
  if (!sb) return false; sb.click(); await sleep(1200);
  const o = leaf(${JSON.stringify(sort)}); if (!o) return false; o.click(); await sleep(800);
  const s = leaf('Show results'); if (s) s.click(); return true; })()`;

function parseCard(c) {
  const parts = c.text.split(' | ');
  const pricePart = parts.find(p => /\$\s*\d/.test(p)) || '';
  const prices = [...pricePart.matchAll(/\$\s*([\d,]+(?:\.\d+)?)/g)].map(m => Number(m[1].replace(/,/g, ''))).filter(Number.isFinite);
  const soldPart = parts.find(p => /\bsold\b/i.test(p)) || '';
  const ratingPart = parts.find(p => /^\d(\.\d)?$/.test(p));
  let pmin = prices[0] ?? null, pmax = pmin, orig = null;
  if (prices.length >= 2) {
    if (/[-–~]\s*\$/.test(pricePart)) { pmin = Math.min(prices[0], prices[1]); pmax = Math.max(prices[0], prices[1]); }
    else if (prices[1] > prices[0]) orig = prices[1];  // "-51%$19.60$40.00"：后面是划线原价
  }
  return { id: c.id, url: c.url, title: c.title, image: c.img, imgs: c.imgs || [], sold: parseSold(soldPart), sold_text: soldPart || null,
    price_min: pmin, price_max: pmax, price_orig: orig, rating: ratingPart ? Number(ratingPart) : null };
}

async function scrollAll(tab, rounds = 12) {
  let prev = 0, stable = 0;
  for (let i = 0; i < rounds && stable < 3; i++) {
    await tab.eval('window.scrollTo(0, document.body.scrollHeight)');
    await sleep(1100 + Math.random() * 900);
    const h = await tab.eval('document.body.scrollHeight');
    stable = h === prev ? stable + 1 : 0; prev = h;
  }
}

// 像真人一样用滚轮在综合页往下滑：商品一批批加载，到底时要等一会儿；连续 10 次没新商品才算到底
async function wheelToBottom(tab, shop, onCaptcha) {
  await tab.front(); await sleep(1200);   // 后台标签页不会加载更多
  const count = () => tab.eval(`(() => { const ids = new Set(); for (const a of document.querySelectorAll('a[href*="/pdp/"],a[href*="/view/product/"]')) { const m = a.href.match(/\\/(\\d{15,})(?:[/?]|$)/); if (m) ids.add(m[1]); } return ids.size; })()`);
  let prev = -1, stable = 0;
  const t0 = Date.now();
  for (let i = 0; i < 400 && stable < 10 && Date.now() - t0 < 20 * 60000; i++) {
    if (await checkVerification(tab, onCaptcha, shop.name || shop.slug)) { stable = 0; prev = -1; }
    for (let k = 0; k < 5; k++) { await tab.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 500, deltaX: 0, deltaY: 160 + Math.floor(Math.random() * 80) }); await sleep(70 + Math.random() * 90); }
    await sleep(1800 + Math.random() * 1400);
    const n = await count();
    stable = n === prev ? stable + 1 : 0; prev = n;
  }
}

// 打开页面并确认没被验证码挡住
async function openChecked(tab, url, onCaptcha, label) {
  await tab.navigate(url);
  await sleep(7000 + Math.random() * 3000);
  try {
    await checkVerification(tab, onCaptcha, label);
    const s = await state(tab);
    if (!/\/store\//.test(s.url) && /\/store\//.test(url)) {
      await tab.navigate(url); await sleep(8000);
      await checkVerification(tab, onCaptcha, label);
    }
    return { ok: true };
  } catch (e) {
    if (e.code === 'CAPTCHA_TIMEOUT') return { ok: false, status: 'captcha_timeout' };
    if (e.code === 'PROXY_ERROR') return { ok: false, status: 'proxy_error' };
    throw e;
  }
}

/**
 * 采集一家店。返回 { ok, status, header, items: Map(id -> item + cats:Set) , views }
 */
async function crawlShop(shop, { onCaptcha } = {}) {
  const tab = await Tab.open();
  const items = new Map();
  const add = (list, cat) => {
    for (const c of list) {
      const it = parseCard(c);
      if (shop.mine && it.sold == null) it.sold = 0;   // 我的店铺：0 销量的也记
      const prev = items.get(it.id);
      if (prev) { if (cat) prev.cats.add(cat); if (prev.sold == null && it.sold != null) Object.assign(prev, { ...it, cats: prev.cats, rank: prev.rank }); }
      else items.set(it.id, { ...it, cats: new Set(cat ? [cat] : []) });
    }
  };
  const views = [];
  let keepTab = false;
  try {
    const o = await openChecked(tab, shop.url, onCaptcha, shop.name || shop.slug);
    if (!o.ok) { keepTab = o.status === 'captcha_timeout'; return { ok: false, status: o.status }; }
    const header = JSON.parse(await tab.eval(HEADER));
    if (shop.mine) await wheelToBottom(tab, shop, onCaptcha); else await scrollAll(tab);
    await checkVerification(tab, onCaptcha, shop.name || shop.slug);
    const first = JSON.parse(await tab.eval(CARDS));
    add(first, null); views.push(['综合', first.length]);
    first.forEach((c, i) => { const it = items.get(c.id); if (it && it.rank == null) it.rank = i + 1; });
    if (!first.length) return { ok: true, status: 'empty', header, items, views };
    if (shop.mine) {   // 我的店铺：综合页滑到底就是全部商品，不再切分类 / 价格排序
      const key = u => String(u || '').split('~')[0], freq = new Map();
      for (const it of items.values()) for (const u of new Set(it.imgs.map(key))) freq.set(u, (freq.get(u) || 0) + 1);
      for (const it of items.values()) it.image = it.imgs.find(u => (freq.get(key(u)) || 0) < 3) || '';
      return { ok: true, status: 'ok', header, items, views, full: true };
    }

    // 分类：每个分类单独看一遍
    let cats = [];
    try { cats = JSON.parse(await tab.eval(LIST_CATS) || '[]'); } catch {}
    for (const cat of cats) {
      try {
        await sleep(2500 + Math.random() * 3000);
        if (!(await tab.eval(PICK_CAT(cat)))) { views.push([cat, 'no option']); continue; }
        await sleep(4500);
        await checkVerification(tab, onCaptcha, shop.name || shop.slug);
        await scrollAll(tab, 8);
        await checkVerification(tab, onCaptcha, shop.name || shop.slug);
        const list = JSON.parse(await tab.eval(CARDS));
        add(list, cat); views.push([cat, list.length]);
      } catch (e) { if (e.code === 'CAPTCHA_TIMEOUT' || e.code === 'PROXY_ERROR') throw e; views.push([cat, 'error: ' + e.message.slice(0, 60)]); }
    }
    // 回到全部类目，再按价格两头各看一遍
    try { if (cats.length) { await tab.eval(PICK_CAT('')); await sleep(4000); } } catch {}
    for (const sort of ['Price: Low-High', 'Price: High-Low']) {
      try {
        await sleep(2500 + Math.random() * 3000);
        if (!(await tab.eval(PICK_SORT(sort)))) { views.push([sort, 'no option']); continue; }
        await sleep(4500);
        await checkVerification(tab, onCaptcha, shop.name || shop.slug);
        await scrollAll(tab, 8);
        await checkVerification(tab, onCaptcha, shop.name || shop.slug);
        const list = JSON.parse(await tab.eval(CARDS));
        add(list, null); views.push([sort, list.length]);
      } catch (e) { if (e.code === 'CAPTCHA_TIMEOUT' || e.code === 'PROXY_ERROR') throw e; views.push([sort, 'error: ' + e.message.slice(0, 60)]); }
    }
    // 同一张图出现在 3 个以上商品上 = 活动角标，换成该商品自己的其他图；没有就留空（保留数据库里原来的）
    const key = u => String(u || '').split('~')[0];
    const freq = new Map();
    for (const it of items.values()) for (const u of new Set(it.imgs.map(key))) freq.set(u, (freq.get(u) || 0) + 1);
    for (const it of items.values()) {
      const own = it.imgs.find(u => (freq.get(key(u)) || 0) < 3);
      it.image = own || '';
    }
    await checkVerification(tab, onCaptcha, shop.name || shop.slug);
    return { ok: true, status: 'ok', header, items, views, cats };
  } catch (e) {
    if (e.code !== 'CAPTCHA_TIMEOUT' && e.code !== 'PROXY_ERROR') throw e;
    keepTab = e.code === 'CAPTCHA_TIMEOUT';
    return { ok: false, status: keepTab ? 'captcha_timeout' : 'proxy_error' };
  } finally {
    if (!keepTab) await tab.close();
  }
}

// ---------- 手机版（默认）：标签页伪装成 iPhone 打开店铺页，读热销前 20，销量是精确数 ----------
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
async function mobileTab() {
  const tab = await Tab.open();
  await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await tab.send('Emulation.setUserAgentOverride', { userAgent: MOBILE_UA, platform: 'iPhone' });
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  // 统计这个标签页实际用了多少流量（走住宅代理）
  tab.bytes = 0;
  tab.onEvent = m => { if (m.method === 'Network.loadingFinished') tab.bytes += m.params.encodedDataLength || 0; };
  await tab.send('Network.enable');
  // 默认像正常浏览一样加载图片和字体（用户要求，2026-11-20）；BLOCK_IMAGES=1 可改成不下载图片省流量
  if (process.env.BLOCK_IMAGES === '1') {
    await tab.send('Network.setBlockedURLs', { urls: ['*.webp*', '*.jpeg*', '*.jpg*', '*.png*', '*.gif*', '*.avif*', '*~tplv-*', '*.mp4*', '*.woff*'] });
  }
  return tab;   // 不开触屏模拟：要用滚轮事件往下滑，实测这样才会一直加载
}
// 手机版卡片文字像 "标题 | Free shipping | 4.4 | 23466 sold | $ | 27.04 | $44.38 | Buy"
function parseMobileCard(c) {
  const parts = c.text.replace(/\$\s*\|\s*/g, '$').split(' | ').map(s => s.trim());
  const priceParts = parts.filter(p => /^\$\s*[\d,]+(\.\d+)?(\s*[-–~]\s*\$?\s*[\d,]+(\.\d+)?)?$/.test(p));
  const nums = p => [...p.matchAll(/([\d,]+(?:\.\d+)?)/g)].map(m => Number(m[1].replace(/,/g, '')));
  let pmin = null, pmax = null, orig = null;
  if (priceParts.length) {
    const first = nums(priceParts[0]);
    pmin = first[0]; pmax = first[1] ?? first[0];
    if (priceParts[1]) { const o = nums(priceParts[1])[0]; if (o > pmin) orig = o; }
  }
  const soldPart = parts.find(p => /\bsold\b/i.test(p)) || '';
  const ratingPart = parts.find(p => /^\d(\.\d)?$/.test(p));
  return { id: c.id, url: c.url, title: c.title, image: c.img, imgs: c.imgs || [], sold: parseSold(soldPart), sold_text: soldPart || null,
    price_min: pmin, price_max: pmax, price_orig: orig, rating: ratingPart ? Number(ratingPart) : null };
}
const MOBILE_MAX_ROUNDS = Number(process.env.MOBILE_MAX_ROUNDS || 600);   // 每轮约 6 个商品
const MOBILE_MAX_MIN = Number(process.env.MOBILE_MAX_MIN || 30);
const ZERO_TAIL = Number(process.env.ZERO_TAIL || 8);   // 连续多少个 0 销量商品就停止下滑
const CLOSE_POPUP = `(() => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const el = [...document.querySelectorAll('[class*="closeIcon"],[aria-label*="close" i],[data-e2e*="close" i]')].find(vis);
  if (!el) return false; el.click(); return true; })()`;
const COUNT_M = `(() => { const ids = new Set(); for (const a of document.querySelectorAll('a')) { const m = a.href.match(/\\/(\\d{15,})(?:[/?]|$)/); if (m) ids.add(m[1]); }
  const v = JSON.parse(${STATE});
  return JSON.stringify({ n: ids.size, y: Math.round(scrollY), captcha: v.captcha, netError: v.netError }); })()`;
// limit：只读前多少个（店铺页按销量排）；0 / 不传 = 滑到底读全店
async function crawlShopMobile(shop, { onCaptcha, limit = 0 } = {}) {
  const keepZero = !!shop.mine;   // 我的店铺：一直滑到底，0 销量的商品也记（销量记 0），第一次出单也能看到
  const tab = await mobileTab();
  const items = new Map();
  let keepTab = false;
  try {
    const o = await openChecked(tab, shop.url, onCaptcha, shop.name || shop.slug);
    if (!o.ok) { keepTab = o.status === 'captcha_timeout'; return { ok: false, status: o.status }; }
    await tab.front(); await sleep(1500);   // 放到前台，后台标签页不会加载更多
    const header = JSON.parse(await tab.eval(HEADER));
    // 页面会弹「新人优惠券」之类的弹窗把页面锁住，先关掉（可能有两层）
    for (let k = 0; k < 3; k++) { if (!(await tab.eval(CLOSE_POPUP))) break; await sleep(1200); }
    // 像真人一样用滚轮往下滑，商品会一批批加载，直到连续几次都没有新商品
    const count = async () => JSON.parse(await tab.eval(COUNT_M));
    let prev = -1, stable = 0, y0 = -1, stuck = 0, zeroStop = false;
    const t0 = Date.now(), verificationBase = tab.captchaWaitMs || 0;
    // 店铺页按销量从高到低排：最后连续 ZERO_TAIL 个商品都是 0 销量（不显示 sold）→ 后面也都是 0，停止下滑
    const zeroTail = async () => {
      const cards = JSON.parse(await tab.eval(CARDS)).filter(c => c.id !== shop.seller_id && /\$\s*(\|\s*)?\d/.test(c.text));
      if (cards.length < ZERO_TAIL) return false;
      return cards.slice(-ZERO_TAIL).every(c => { const s = parseMobileCard(c).sold; return s == null || s === 0; });
    };
    // 中途偶尔会停十几秒才加载下一批，所以连续 10 次没新商品才算到底
    for (let i = 0; i < MOBILE_MAX_ROUNDS && stable < 10 && !zeroStop && !(limit && prev >= limit + 5) && Date.now() - t0 - ((tab.captchaWaitMs || 0) - verificationBase) < MOBILE_MAX_MIN * 60000; i++) {
      if (await checkVerification(tab, onCaptcha, shop.name || shop.slug)) { stable = 0; prev = -1; y0 = -1; stuck = 0; }
      for (let k = 0; k < 5; k++) { await tab.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 195, y: 500, deltaX: 0, deltaY: 110 + Math.floor(Math.random() * 70) }); await sleep(70 + Math.random() * 90); }
      await sleep(1700 + Math.random() * 1300);
      const c = await count();
      if (c.captcha || c.netError) {
        await checkVerification(tab, onCaptcha, shop.name || shop.slug);
        stable = 0; prev = -1; y0 = -1; stuck = 0; continue;
      }
      if (c.y === y0) { stuck++; if (stuck % 2 === 0) await tab.eval(CLOSE_POPUP); } else stuck = 0;  // 没滚动 = 又被弹窗挡住
      y0 = c.y;
      stable = c.n === prev ? stable + 1 : 0; prev = c.n;
      if (!keepZero && i % 3 === 2 && c.n >= ZERO_TAIL) zeroStop = await zeroTail();
    }
    await checkVerification(tab, onCaptcha, shop.name || shop.slug);
    let list = JSON.parse(await tab.eval(CARDS))
      .filter(c => c.id !== shop.seller_id && /\$\s*(\|\s*)?\d/.test(c.text)); // 只要带价格的商品卡片（去掉页头、底部推荐词）
    // 0 销量的商品不记录（按销量排，它们都在最后）
    const parsed = list.map(c => parseMobileCard(c).sold);
    let cut = list.length; while (!keepZero && cut > 0 && (parsed[cut - 1] == null || parsed[cut - 1] === 0)) cut--;
    const zeroDropped = list.length - cut; list = list.slice(0, cut);
    (limit ? list.slice(0, limit) : list).forEach((c, i) => { const it = parseMobileCard(c); if (keepZero && it.sold == null) it.sold = 0; it.rank = i + 1; it.cats = new Set(); items.set(it.id, it); });
    const key = u => String(u || '').split('~')[0];
    const freq = new Map();
    for (const it of items.values()) for (const u of new Set(it.imgs.map(key))) freq.set(u, (freq.get(u) || 0) + 1);
    for (const it of items.values()) it.image = it.imgs.find(u => (freq.get(key(u)) || 0) < 3) || '';
    const full = !limit || list.length < limit || zeroStop;
    return { ok: true, status: items.size ? 'ok' : 'empty', header, items, full, zeroStop, zeroDropped, mb: +(tab.bytes / 1048576).toFixed(1),
      views: [[full ? '全店' : `前 ${limit}`, items.size]], cats: null };
  } catch (e) {
    if (e.code !== 'CAPTCHA_TIMEOUT' && e.code !== 'PROXY_ERROR') throw e;
    keepTab = e.code === 'CAPTCHA_TIMEOUT';
    return { ok: false, status: keepTab ? 'captcha_timeout' : 'proxy_error' };
  } finally { if (!keepTab) await tab.close(); }
}

// 从任意链接（店铺 / 商品 / 短链）找到店铺
async function resolveStore(url, { onCaptcha } = {}) {
  onCaptcha = onCaptcha || (async (label, info) => notify('【整店监控】解析链接时自动验证未完成，请打开 ' + VNC_URL + ' 手动验证，通过后自动继续（最多等 ' + info.waitMin + ' 分钟）。'));
  const direct = String(url).match(/\/store\/([^/?#]+)\/(\d{10,})/);
  if (direct) return { slug: direct[1], seller_id: direct[2], url: `https://shop.tiktok.com/us/store/${direct[1]}/${direct[2]}` };
  const tab = process.env.CRAWL_MODE === 'desktop' ? await Tab.open() : await mobileTab();
  let keepTab = false;
  try {
    const o = await openChecked(tab, url, onCaptcha, '解析店铺链接');
    if (!o.ok) { keepTab = o.status === 'captcha_timeout'; return null; }
    const href = await tab.eval(`(() => { if (/\\/store\\//.test(location.href)) return location.href;
      const a = document.querySelector('a[href*="/store/"]'); return a ? a.href : null; })()`);
    const m = String(href || '').match(/\/store\/([^/?#]+)\/(\d{10,})/);
    return m ? { slug: m[1], seller_id: m[2], url: `https://shop.tiktok.com/us/store/${m[1]}/${m[2]}` } : null;
  } finally { if (!keepTab) await tab.close(); }
}

// CRAWL_MODE=desktop 可切回电脑版（切分类凑全店，销量是约数）。
// 我的店铺固定用电脑版：手机版店铺页对它只返回 21 个（接口返回成功但不给后面的），电脑版能看到全部商品（2026-11-25）
const crawl = (shop, opts) => (process.env.CRAWL_MODE === 'desktop' || shop.mine ? crawlShop : crawlShopMobile)(shop, opts);
module.exports = { crawl, crawlShop, crawlShopMobile, resolveStore, parseCard, parseMobileCard };
