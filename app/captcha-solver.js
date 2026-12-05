'use strict';
// TikTok 验证码自动处理（拼图滑块 / 旋转图片）。
// 图片分析在页面的「隔离环境」里做（页面自己的脚本看不到），算出缺口位置或旋转角度后，
// 用 CDP 模拟真人鼠标拖动：先快后慢、上下轻微抖动、偶尔超过一点再拉回，边拖边看拼图块/图片实际位置，对准再松手。
// 选相同物体等识别类验证码不处理：点「刷新」换一张，换不到能处理的就交回人工。
// 用法：const { autoSolve } = require('./captcha-solver'); const r = await autoSolve(tab);  // r = { ok, tries, type, reason }
const fs = require('fs');
const path = require('path');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const MAX_TRIES = Number(process.env.CAPTCHA_AUTO_TRIES || 5);      // 最多拖几次
const MAX_REFRESH = Number(process.env.CAPTCHA_AUTO_REFRESH || 3);  // 遇到处理不了的类型最多刷新几次
const BUDGET_MS = Number(process.env.CAPTCHA_AUTO_SEC || 120) * 1000;
const PRESHOT = process.env.CAPTCHA_PRESHOT !== '0';   // 松手前截图，失败时随调试信息保存
const DEBUG_DIR = process.env.CAPTCHA_DEBUG_DIR || '/opt/tk-radar/data/sales-tracker/captcha-debug';
const log = (...a) => console.error('[captcha-auto]', ...a);

// ── 页面侧代码（隔离环境）
const LIB = String.raw`(() => {
if (self.__cs) return 'ok';
const vis = e => { if (!e || !e.isConnected) return false; const r = e.getBoundingClientRect(); if (r.width < 4 || r.height < 4) return false;
  const s = getComputedStyle(e); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
const all = (s, root = document) => { try { return [...root.querySelectorAll(s)].filter(vis); } catch (e) { return []; } };
const one = (s, root) => all(s, root)[0] || null;
const rect = e => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
const inside = (a, b) => b.x >= a.x - 2 && b.y >= a.y - 2 && b.x + b.w <= a.x + a.w + 2 && b.y + b.h <= a.y + a.h + 2;
const rotOf = (e, stop) => { let a = 0;
  for (let x = e; x && x !== stop && x !== document.body; x = x.parentElement) {
    const s = getComputedStyle(x);
    const m = (s.transform || '').match(/matrix(?:3d)?\(([^)]+)\)/);
    if (m) { const v = m[1].split(',').map(Number); a += Math.atan2(v[1], v[0]) * 180 / Math.PI; }
    if (s.rotate && s.rotate !== 'none') { const d = parseFloat(s.rotate.split(' ').pop());
      if (Number.isFinite(d)) a += /rad/.test(s.rotate) ? d * 180 / Math.PI : /turn/.test(s.rotate) ? d * 360 : d; }
  }
  return a; };
const st = {};
function detect() {
  for (const k of Object.keys(st)) delete st[k];
  const wrap = one('.captcha-verify-container') || one('.captcha-disable-scroll') || one('#captcha_container')
    || one('[class*="captcha_verify_container"]') || one('[class*="captcha-verify-container"]');
  if (!wrap) return { present: false, text: (document.body ? document.body.innerText : '').slice(0, 200) };
  st.wrap = wrap;
  const imgs = all('img', wrap);
  const ready = imgs.length > 0 && imgs.every(i => i.complete && i.naturalWidth > 0);
  let btn = one('.secsdk-captcha-drag-icon', wrap) || one('#captcha_slide_button', wrap)
    || all('div[draggable=true]', wrap).filter(d => !d.querySelector('img')).pop()
    || one('[class*="drag-icon"],[class*="slide-btn"],[class*="slider-btn"],[class*="slide_btn"]', wrap);
  let bar = one('.captcha_verify_slide--slidebar', wrap);
  if (!bar && btn) for (let x = btn.parentElement; x && x !== wrap; x = x.parentElement) if (rect(x).w > rect(btn).w * 3) { bar = x; break; }
  let type = 'unknown';
  const bg = one('#captcha-verify-image', wrap);
  let piece = one('img.captcha_verify_img_slide', wrap) || one('[class*="img_slide"]', wrap);
  if (bg && !piece) piece = all('div[draggable=true] img', wrap).find(i => i !== bg) || all('.cap-absolute img', wrap).find(i => i !== bg) || null;
  let inner = one('[data-testid=whirl-inner-img]', wrap) || one('img.cap-absolute', wrap);
  let outer = one('[data-testid=whirl-outer-img]', wrap);
  if (inner && !outer) outer = imgs.find(i => i !== inner && inside(rect(i), rect(inner))) || null;
  if (bg && piece && btn) { type = 'puzzle'; Object.assign(st, { bg, piece }); }
  else if (inner && outer && btn) { type = 'rotate'; Object.assign(st, { inner, outer }); }
  else if (btn && imgs.length >= 2) {
    // 选择器都没命中：按图片之间的关系猜
    for (const a of imgs) for (const b of imgs) {
      if (a === b || type !== 'unknown') continue;
      const ra = rect(a), rb = rect(b);
      if (!inside(ra, rb) || rb.w * rb.h > ra.w * ra.h * 0.8) continue;
      const concentric = Math.abs(ra.x + ra.w / 2 - rb.x - rb.w / 2) < 3 && Math.abs(ra.y + ra.h / 2 - rb.y - rb.h / 2) < 3;
      if (concentric && Math.abs(rb.w - rb.h) < 3) { type = 'rotate'; Object.assign(st, { inner: b, outer: a }); }
      else if (ra.w / ra.h > 1.3) { type = 'puzzle'; Object.assign(st, { bg: a, piece: b }); }
    }
  }
  if (type === 'unknown' && one('.verify-captcha-submit-button, .cap-relative button.cap-w-full', wrap)) type = 'select';
  Object.assign(st, { btn, bar });
  const R = e => e ? rect(e) : null;
  return { present: true, ready, type, text: wrap.innerText.slice(0, 200),
    srcs: imgs.map(i => i.currentSrc || i.src).filter(Boolean).slice(0, 6),
    key: (st.bg || st.outer || imgs[0] || {}).src || '',
    btn: R(btn), bar: R(bar), bg: R(st.bg), piece: R(st.piece), inner: R(st.inner), outer: R(st.outer),
    pieceSrc: st.piece && (st.piece.currentSrc || st.piece.src), bgSrc: st.bg && (st.bg.currentSrc || st.bg.src),
    innerSrc: st.inner && (st.inner.currentSrc || st.inner.src), outerSrc: st.outer && (st.outer.currentSrc || st.outer.src),
    angleBase: st.inner ? rotOf(st.inner, wrap) - rotOf(st.outer, wrap) : 0 };
}
async function px(src, w, h) {
  const b = await (await fetch(src)).blob();
  const bm = await createImageBitmap(b);
  const c = new OffscreenCanvas(w, h); const g = c.getContext('2d'); g.drawImage(bm, 0, 0, w, h);
  return g.getImageData(0, 0, w, h).data;
}
async function solvePuzzle(bgSrc, pieceSrc) {
  const rb = rect(st.bg), rp = rect(st.piece);
  const k = Math.max(1, (st.bg.naturalWidth || rb.w) / rb.w);
  const W = Math.round(rb.w * k), H = Math.round(rb.h * k), pw = Math.max(4, Math.round(rp.w * k)), ph = Math.max(4, Math.round(rp.h * k));
  const B = await px(bgSrc, W, H), P = await px(pieceSrc, pw, ph);
  const G = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) G[i] = 0.299 * B[i * 4] + 0.587 * B[i * 4 + 1] + 0.114 * B[i * 4 + 2];
  const M = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x;
    const gx = G[i - W + 1] + 2 * G[i + 1] + G[i + W + 1] - G[i - W - 1] - 2 * G[i - 1] - G[i + W - 1];
    const gy = G[i + W - 1] + 2 * G[i + W] + G[i + W + 1] - G[i - W - 1] - 2 * G[i - W] - G[i - W + 1];
    M[i] = Math.sqrt(gx * gx + gy * gy); }
  const A = (x, y) => (x < 0 || y < 0 || x >= pw || y >= ph) ? 0 : P[(y * pw + x) * 4 + 3];
  let transparent = 0; for (let i = 3; i < P.length; i += 4) if (P[i] < 200) transparent++;
  const pts = [];
  if (transparent > pw * ph * 0.05) {
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) if (A(x, y) > 128 && (A(x - 1, y) <= 128 || A(x + 1, y) <= 128 || A(x, y - 1) <= 128 || A(x, y + 1) <= 128)) pts.push([x, y]);
  } else { // 拼图块没有透明边：用它的外框
    for (let x = 0; x < pw; x++) pts.push([x, 0], [x, ph - 1]); for (let y = 0; y < ph; y++) pts.push([0, y], [pw - 1, y]);
  }
  if (pts.length < 10) return { error: 'no_outline' };
  const x0 = (rp.x - rb.x) * k, y0 = Math.round((rp.y - rb.y) * k);
  let best = { s: -1 }, second = -1;
  const xs = Math.max(1, Math.round(x0 + pw * 0.6)), xe = W - pw;
  for (let dy = -3; dy <= 3; dy++) { const yy = y0 + dy;
    for (let x = xs; x <= xe; x++) { let s = 0, n = 0;
      for (const [a, b] of pts) { const X = x + a, Y = yy + b; if (Y < 1 || Y >= H - 1 || X >= W - 1) continue; s += M[Y * W + X]; n++; }
      if (n < pts.length * 0.7) continue; s /= n;
      if (s > best.s) { if (best.x == null || Math.abs(best.x - x) > pw / 3) second = best.s; best = { s, x, y: yy }; }
      else if (Math.abs(best.x - x) > pw / 3 && s > second) second = s; } }
  if (best.x == null) return { error: 'no_match' };
  return { target: best.x / k, cur: rp.x - rb.x, score: Math.round(best.s), ratio: second > 0 ? +(best.s / second).toFixed(2) : null };
}
async function solveRotate(outerSrc, innerSrc) {
  const ro = rect(st.outer), ri = rect(st.inner);
  const k = Math.max(1, (st.outer.naturalWidth || ro.w) / ro.w);
  const OW = Math.round(ro.w * k), OH = Math.round(ro.h * k), IW = Math.round(ri.w * k), IH = Math.round(ri.h * k);
  const O = await px(outerSrc, OW, OH), I = await px(innerSrc, IW, IH);
  const cx = (ri.x + ri.w / 2 - ro.x) * k, cy = (ri.y + ri.h / 2 - ro.y) * k, R = Math.min(IW, IH) / 2;
  const N = 360, ringI = [], ringO = [];
  const samp = (D, w, h, x, y) => { x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= w || y >= h) return null;
    const i = (y * w + x) * 4; return D[i + 3] > 200 ? [D[i], D[i + 1], D[i + 2]] : null; };
  for (let a = 0; a < N; a++) { const t = a * 2 * Math.PI / N, c = Math.cos(t), s = Math.sin(t);
    const avg = list => { const v = list.filter(Boolean); if (!v.length) return null; return [0, 1, 2].map(j => v.reduce((p, q) => p + q[j], 0) / v.length); };
    ringI.push(avg([2, 3, 4, 5].map(d => samp(I, IW, IH, IW / 2 + (R - d * k) * c, IH / 2 + (R - d * k) * s))));
    ringO.push(avg([2, 3, 4, 5].map(d => samp(O, OW, OH, cx + (R + d * k) * c, cy + (R + d * k) * s)))); }
  let best = { c: Infinity, a: 0 };
  for (let f = 0; f < N; f++) { let c = 0, n = 0;
    for (let a = 0; a < N; a++) { const p = ringI[a], q = ringO[(a + f) % N]; if (!p || !q) continue;
      c += Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]); n++; }
    if (n > N * 0.5 && c / n < best.c) best = { c: c / n, a: f }; }
  if (!Number.isFinite(best.c)) return { error: 'no_ring' };
  return { target: best.a, cost: Math.round(best.c) };
}
const pieceOff = () => st.piece && st.bg && st.piece.isConnected ? rect(st.piece).x - rect(st.bg).x : null;
const angle = () => st.inner && st.inner.isConnected ? rotOf(st.inner, st.wrap) - rotOf(st.outer, st.wrap) : null;
function refresh() {
  const w = st.wrap || document;
  const b = one('#captcha_refresh_button', w) || one('.secsdk_captcha_refresh', w) || one('[class*="refresh"]', w)
    || all('a,button,div,span', w).find(e => /^\s*(refresh|刷新)\s*$/i.test(e.innerText || '') || /refresh/i.test(e.getAttribute('aria-label') || ''));
  if (!b) return null; const r = rect(b); return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}
self.__cs = { detect, solvePuzzle, solveRotate, pieceOff, angle, refresh };
return 'ok';
})()`;

class Solver {
  // 鼠标起点放在采集时滚轮所在的位置附近（手机页 390 宽，原来的起点可能在屏幕外，一出手就是从屏幕外“飞”进来）
  // opts.touch：手机模式的页面用手指（触屏事件）拖，电脑模式用鼠标。手机页上用鼠标拖哪怕对准了也会被判失败
  constructor(tab, opts = {}) { this.tab = tab; this.ctx = null; this.mx = rnd(170, 220); this.my = rnd(460, 540); this.touch = !!opts.touch; }
  async ensure() {
    if (this.ctx) { // 页面换了就重建
      const r = await this.tab.send('Runtime.evaluate', { expression: 'typeof self.__cs', contextId: this.ctx, returnByValue: true }).catch(() => null);
      if (r && r.result && r.result.value === 'object') return;
    }
    const tree = await this.tab.send('Page.getFrameTree');
    const w = await this.tab.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'cs' + Date.now() });
    this.ctx = w.executionContextId; this.frameId = tree.frameTree.frame.id;
    await this.tab.send('Runtime.evaluate', { expression: LIB, contextId: this.ctx, returnByValue: true });
  }
  async ev(expr) {
    await this.ensure();
    const r = await this.tab.send('Runtime.evaluate', { expression: expr, contextId: this.ctx, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('page_js: ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text).slice(0, 200));
    return r.result.value;
  }
  // 图片地址：http(s) 优先从浏览器缓存取（不再联网，也不受跨域限制），blob/data 直接在页面里读
  async src(url) {
    if (!/^https?:/.test(url || '')) return url;
    try {
      const r = await this.tab.send('Page.getResourceContent', { frameId: this.frameId, url });
      if (r.base64Encoded) return 'data:image/png;base64,' + r.content;
    } catch {}
    return url;
  }
  async mouse(type, x, y, pressed) {
    this.mx = x; this.my = y;
    if (this.touch) {   // 手指：按下 / 滑动 / 抬起；没按下时手指不会“悬停”，不发事件
      const pt = [{ x, y, radiusX: rnd(5, 8), radiusY: rnd(5, 8), force: rnd(0.4, 0.8), id: 1 }];
      if (type === 'mousePressed') return this.tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt });
      if (type === 'mouseMoved' && pressed) return this.tab.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt });
      if (type === 'mouseReleased') return this.tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      return;
    }
    await this.tab.send('Input.dispatchMouseEvent', { type, x, y, button: (type === 'mouseMoved' && !pressed) ? 'none' : 'left',
      buttons: pressed ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse' });
  }
  async moveTo(x, y, steps) { // 从当前位置走曲线过去
    const sx = this.mx, sy = this.my, bend = rnd(-40, 40);
    for (let i = 1; i <= steps; i++) { const t = i / steps, e = t * t * (3 - 2 * t);
      await this.mouse('mouseMoved', sx + (x - sx) * e + Math.sin(Math.PI * t) * bend * 0.3, sy + (y - sy) * e + Math.sin(Math.PI * t) * bend, false);
      await sleep(rnd(8, 22)); }
  }
  async click(x, y) {
    await this.moveTo(x + rnd(-3, 3), y + rnd(-3, 3), 12 + Math.floor(rnd(0, 8)));
    await sleep(rnd(80, 200)); await this.mouse('mousePressed', this.mx, this.my, true);
    await sleep(rnd(60, 140)); await this.mouse('mouseReleased', this.mx, this.my, false);
  }
  // 拖滑块，直到 measure() 读数到达 target（拼图：拼图块相对背景图的左偏移；旋转：内外图相对角度）
  async drag(info, target, measure, openGain) {
    const b = info.btn, bar = info.bar || { x: b.x, w: b.w * 8 };
    const maxTravel = Math.max(40, bar.x + bar.w - b.x - b.w + 6);
    const sx = b.x + b.w * rnd(0.35, 0.65), sy = b.y + b.h * rnd(0.35, 0.65);
    await this.moveTo(sx, sy, 14 + Math.floor(rnd(0, 10)));
    await sleep(rnd(120, 350));
    await this.mouse('mousePressed', sx, sy, true);
    await sleep(rnd(60, 160));
    let y = sy, dx = 0;
    const m0 = await this.ev(measure);
    const step = async nx => { dx = Math.max(0, Math.min(maxTravel, nx)); y += rnd(-0.6, 0.6); y = Math.max(sy - 3, Math.min(sy + 3, y));
      await this.mouse('mouseMoved', sx + dx, y, true); await sleep(rnd(10, 26)); };
    // 1) 先拖一小段，看拖 1 像素拼图块/图片动多少
    const probe = rnd(12, 18);
    for (let i = 1; i <= 5; i++) await step(probe * i / 5);
    await sleep(60);
    let m1 = await this.ev(measure);
    // 拼图块/图片有时慢半拍才跟上：不停下来，顺着方向继续小步往前拖，边拖边量，最多到 40 像素。
    // 量不到比例就只能估算着拖，之前不少失败就是这样少拖了一截。
    const moved = () => m0 != null && m1 != null && Math.abs(m1 - m0) > 0.05 * Math.max(1, dx);
    const probeMax = Math.min(40, maxTravel * 0.3);
    while (m0 != null && !moved() && dx < probeMax) { await step(dx + rnd(2.5, 4)); m1 = await this.ev(measure); }
    if (m0 != null && m1 != null && !moved()) { await sleep(rnd(100, 160)); m1 = await this.ev(measure); }
    const rot = info.kind === 'rotate';
    const mod = v => ((v % 360) + 360) % 360;
    let gain = (m0 != null && m1 != null) ? (m1 - m0) / dx : 0;
    const closed = Math.abs(gain) > 0.05;
    // 进度坐标：往右拖时读数增加的方向为正。旋转：读数要转到 ≡ target (mod 360)
    const dir = closed && gain < 0 ? -1 : 1;
    const base = closed ? m0 : 0;
    gain = closed ? Math.abs(gain) : openGain;
    const prog = v => rot ? mod(dir * (v - base)) : v;
    const goal = rot ? mod(dir * (target - base)) : target;
    const cur = closed ? prog(m1) : (rot ? gain * dx : (m0 || 0) + gain * dx);
    const remain = (goal - cur) / gain;
    let endX = Math.max(0, Math.min(maxTravel, dx + remain));
    // 2) 先快后慢拖过去，一半概率多拖一点再拉回
    const over = Math.random() < 0.5 ? rnd(2, 6) : 0;
    const from = dx, n = Math.max(12, Math.round(Math.abs(endX + over - from) / rnd(4, 7)));
    for (let i = 1; i <= n; i++) { const t = i / n, e = 1 - Math.pow(1 - t, 3); await step(from + (endX + over - from) * e); if (i > n * 0.75) await sleep(rnd(8, 25)); }
    if (over) { await sleep(rnd(80, 200)); const k = 3 + Math.floor(rnd(0, 3)); const o = dx; for (let i = 1; i <= k; i++) await step(o - over * i / k); }
    // 3) 看实际位置微调
    let last = null;
    if (closed) for (let i = 0; i < 25; i++) {
      await sleep(rnd(30, 70));
      const v = await this.ev(measure); if (v == null) break;
      let err = goal - prog(v); if (rot) { if (err > 180) err -= 360; if (err < -180) err += 360; }
      last = err;
      const tol = rot ? 1.2 : 0.6;
      if (Math.abs(err) <= tol) break;
      const mv = err / gain; await step(dx + Math.sign(mv) * Math.min(Math.abs(mv), rnd(1, 3)));
    }
    // 松手前本来就有一下停顿：顺手截一张图（页面察觉不到，不额外延长停顿），失败时存下来，
    // 以后能直接看出是没对准还是对准了却没被放行。
    const pause = rnd(150, 400), tp = Date.now();
    this.preShot = PRESHOT ? await this.tab.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 }).catch(() => null) : null;
    await sleep(Math.max(0, pause - (Date.now() - tp)));
    await this.mouse('mouseReleased', this.mx, this.my, false);
    return { closed, gain: +gain.toFixed(3), dx: Math.round(dx), err: last == null ? null : +last.toFixed(1) };
  }
}

async function waitWidget(s, ms) {
  const end = Date.now() + ms; let d = null;
  while (Date.now() < end) {
    d = await s.ev('self.__cs.detect()').catch(e => ({ present: false, error: e.message }));
    if (d.present && d.ready && d.btn) return d;
    if (d.present && d.type === 'select') return d;
    await sleep(500);
  }
  return d;
}

async function saveDebug(tab, s, tag, info) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const shot = await tab.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }).catch(() => null);
    if (shot) fs.writeFileSync(path.join(DEBUG_DIR, `${stamp}-${tag}.jpg`), Buffer.from(shot.data, 'base64'));
    if (s && s.preShot && s.preShot.data) fs.writeFileSync(path.join(DEBUG_DIR, `${stamp}-${tag}-release.jpg`), Buffer.from(s.preShot.data, 'base64'));
    let html = '';
    try { html = await s.ev(`(document.querySelector('.captcha-verify-container,.captcha-disable-scroll,#captcha_container')||document.body).outerHTML.slice(0,30000)`); } catch {}
    fs.writeFileSync(path.join(DEBUG_DIR, `${stamp}-${tag}.json`), JSON.stringify({ info, html }, null, 1));
    const files = fs.readdirSync(DEBUG_DIR).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 60))) fs.unlinkSync(path.join(DEBUG_DIR, f));
  } catch (e) { log('保存调试信息失败', e.message); }
}

async function autoSolve(tab, opts = {}) {
  const s = new Solver(tab, opts);
  const t0 = Date.now(); let tries = 0, refreshes = 0, type = null, lastKey = null, last = null;
  try {
    await tab.send('Page.bringToFront').catch(() => {});
    let d = await waitWidget(s, 10000);
    if (!d || !d.present) { await saveDebug(tab, s, 'no-widget', d); return { ok: false, tries, type, reason: 'no_widget' }; }
    while (Date.now() - t0 < BUDGET_MS) {
      if (!d.present) return { ok: true, tries, type };
      type = d.type; lastKey = d.key;
      if (type !== 'puzzle' && type !== 'rotate') {
        if (refreshes >= MAX_REFRESH) { await saveDebug(tab, s, 'unsupported-' + type, d); return { ok: false, tries, type, reason: 'unsupported_' + type }; }
        const r = await s.ev('self.__cs.refresh()');
        if (!r) { await saveDebug(tab, s, 'no-refresh-' + type, d); return { ok: false, tries, type, reason: 'unsupported_' + type }; }
        refreshes++; log('类型', type, '处理不了，刷新换一张');
        await s.click(r.x, r.y); await sleep(rnd(2000, 3000));
        d = await waitWidget(s, 8000); if (!d) break; continue;
      }
      if (tries >= MAX_TRIES) break;
      tries++;
      let sol;
      if (type === 'puzzle') sol = await s.ev(`self.__cs.solvePuzzle(${JSON.stringify(await s.src(d.bgSrc))}, ${JSON.stringify(await s.src(d.pieceSrc))})`);
      else sol = await s.ev(`self.__cs.solveRotate(${JSON.stringify(await s.src(d.outerSrc))}, ${JSON.stringify(await s.src(d.innerSrc))})`);
      if (sol.error) { log('第', tries, '次', type, '分析失败', sol.error); last = sol; }
      else {
        const info = { kind: type, btn: d.btn, bar: d.bar };
        const openGain = type === 'puzzle' ? 1 : 360 / Math.max(20, ((d.bar && d.bar.w) || d.btn.w * 8) - d.btn.w);
        const dr = await s.drag(info, sol.target, type === 'puzzle' ? 'self.__cs.pieceOff()' : 'self.__cs.angle()', openGain);
        last = { sol, dr };
        log('第', tries, '次', type, JSON.stringify(last));
      }
      // 等结果：验证框消失 = 通过；还在且换了图 = 没过，再来
      const end = Date.now() + 7000; let changed = false;
      await sleep(1500);
      while (Date.now() < end) {
        d = await s.ev('self.__cs.detect()').catch(() => ({ present: false }));
        if (!d.present) return { ok: true, tries, type };
        if (d.ready && d.key && d.key !== lastKey) { changed = true; break; }
        await sleep(500);
      }
      if (!changed) { // 没自动换图：点刷新
        const r = await s.ev('self.__cs.refresh()').catch(() => null);
        if (r) { await s.click(r.x, r.y); await sleep(rnd(1500, 2500)); }
      }
      await sleep(rnd(800, 2000));
      d = await waitWidget(s, 8000);
      if (!d || !d.present) return { ok: !!d, tries, type };
    }
    await saveDebug(tab, s, 'failed-' + type, { last, d });
    return { ok: false, tries, type, reason: Date.now() - t0 >= BUDGET_MS ? 'time_budget' : 'max_tries' };
  } catch (e) {
    log('出错', e.message);
    await saveDebug(tab, s, 'error', { error: e.message, last });
    return { ok: false, tries, type, reason: 'error: ' + e.message };
  }
}

module.exports = { autoSolve };
