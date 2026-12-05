'use strict';
// 手机尺寸仍使用 CSS 像素坐标和鼠标事件；不切换 viewport、UA、Profile 或 IP。
const fs = require('fs');
const path = require('path');
const { DATA, sleep, notify, VNC_URL } = require('./lib');
if (!process.env.CAPTCHA_DEBUG_DIR) process.env.CAPTCHA_DEBUG_DIR = path.join(DATA, 'captcha-debug');
const { autoSolve } = require('./captcha-solver');
const { inputTab } = require('./captcha-input');
const WAIT_MIN = Number(process.env.CAPTCHA_WAIT_MIN || 90);
const AUTO = process.env.CAPTCHA_AUTO !== '0';
const LOAD_WAIT_SEC = Number(process.env.CAPTCHA_LOAD_WAIT_SEC || 20);     // 页面没加载完时最多再等几秒
const MANUAL_POLL_MS = Number(process.env.CAPTCHA_MANUAL_POLL_SEC || 5) * 1000;
const REMIND_MIN = Number(process.env.CAPTCHA_REMIND_MIN || 30);          // 人工等待多久后再提醒一次（0=不提醒）
const EVENTS = path.join(DATA, 'captcha-events.jsonl');
const STATE = String.raw`(() => {
  const b = document.body ? document.body.innerText : '';
  const visible = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
  const widget = [...document.querySelectorAll('.captcha-verify-container,.captcha-disable-scroll,#captcha_container,[class*="captcha_verify_container"]')].some(visible);
  const challengeFrame = [...document.querySelectorAll('iframe')].some(e => visible(e) && /captcha|geetest/i.test(e.src || ''));
  const products = [...document.querySelectorAll('a[href*="/pdp/"],a[href*="/view/product/"]')].some(visible);
  return JSON.stringify({ url: location.href, title: document.title, len: b.length,
    captcha: widget || challengeFrame || /security check/i.test(document.title) || /verify to continue|drag the (slider|puzzle)|complete the verification/i.test(b.slice(0, 2000)),
    netError: /^chrome-error:/.test(location.href),
    content: products || /\b(sold|followers?|out of stock|no products)\b/i.test(b),
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
      scale: visualViewport ? visualViewport.scale : 1, touch: navigator.maxTouchPoints } });
})()`;
async function state(tab) { return JSON.parse(await tab.eval(STATE)); }
const ready = s => !!s && !s.captcha && !s.netError && s.len > 100 && s.content;
function record(event, label, info = {}) {
  const entry = { at: new Date().toISOString(), event, label, ...info };
  console.log('[tk-shop/verification]', JSON.stringify(entry));
  try {
    if (fs.existsSync(EVENTS) && fs.statSync(EVENTS).size > 3 * 1024 * 1024) fs.renameSync(EVENTS, EVENTS + '.1');
    fs.appendFileSync(EVENTS, JSON.stringify(entry) + '\n');
  } catch (e) { console.error('[tk-shop/verification] log_write_error', e.message); }
}
async function settled(tab, count = 10) {
  for (let i = 0; i < count; i++) {
    const s = await state(tab);
    if (ready(s)) return true;
    if (s.netError) return false;
    await sleep(1000);
  }
  return false;
}
// 手机模式的页面（伪装成 iPhone）上，验证码要的是手指滑动：鼠标拖动哪怕对得严丝合缝也会被判失败（2026-11-24 实测 5/5 被拒）。
// 所以手机页遇到验证码时临时打开「鼠标转触屏」：自动滑动和人在 VNC 里用鼠标拖，页面收到的都是触屏事件；验证结束再关掉。
async function touchMode(tab, on) {
  try {
    if (on && !(await tab.eval('/iPhone|iPad|Android/.test(navigator.userAgent)'))) return false;
    await tab.send('Emulation.setTouchEmulationEnabled', on ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    await tab.send('Emulation.setEmitTouchEventsForMouse', on ? { enabled: true, configuration: 'mobile' } : { enabled: false });
    return on;
  } catch { return false; }
}
async function waitCaptcha(tab, onCaptcha, label) {
  const started = Date.now();
  const id = process.pid + '-' + started + '-' + Math.random().toString(36).slice(2, 7);
  const log = (event, info = {}) => record(event, label, { id, ...info });
  let current = await state(tab);
  if (ready(current)) return true;
  // 页面还没加载完、也还没看到验证码：先多等一会儿（最多 LOAD_WAIT_SEC 秒）。
  // 验证码晚几秒才弹出时同样走自动验证，不会直接发飞书让人去 VNC。
  for (let i = 0; i < LOAD_WAIT_SEC && !current.captcha && !current.netError; i++) {
    await sleep(1000);
    current = await state(tab).catch(() => current);
    if (ready(current)) { log('page_loaded'); return true; }
  }
  log('required', { viewport: current.viewport });
  let touch = false;
  try {
    let result = { ok: false, tries: 0, reason: AUTO ? 'no_widget' : 'disabled' };
    if (AUTO && current.captcha) {
      try {
        await tab.front();
        const input = await inputTab(tab);   // 先用鼠标量好坐标，再切成触屏
        log('input_mapping', input.inputMapping);
        touch = await touchMode(tab, true);
        if (touch) log('touch_mode', { on: true });
        result = await autoSolve(input, { touch });   // 手机页：自动滑动直接发手指的触屏事件
      }
      catch (e) { result = { ok: false, tries: 0, reason: 'error: ' + e.message }; }
      log('auto_result', { widgetOk: !!result.ok, tries: result.tries, type: result.type, reason: result.reason });
      if (await settled(tab, result.ok ? 10 : 2)) {
        log('passed', { via: result.ok ? 'auto' : 'observed', tries: result.tries, type: result.type });
        return true;
      }
    }
    await tab.front();
    if (!touch) touch = await touchMode(tab, true);   // 人在 VNC 里用鼠标拖，也按手指滑动送给页面
    log('manual_wait', { reason: result.reason, waitMin: WAIT_MIN, touch });
    let notified = false;
    if (onCaptcha) {
      try { await onCaptcha(label, { ...result, waitMin: WAIT_MIN }); notified = true; }
      catch (e) { log('notify_error', { reason: e.message }); }
    }
    const tell = async text => {
      if (!notified || typeof notify !== 'function') return;
      try { await notify(text); } catch (e) { log('notify_error', { reason: e.message }); }
    };
    const waitStart = Date.now(), until = waitStart + WAIT_MIN * 60000;
    let reminded = REMIND_MIN <= 0 || REMIND_MIN >= WAIT_MIN;
    while (Date.now() < until) {
      await sleep(MANUAL_POLL_MS);   // 人工滑完后几秒内就能接着采集
      if (tab.ws && tab.ws.readyState !== 1) {   // 验证页在 VNC 里被关掉了：不再空等
        log('tab_closed');
        await tell(`【整店监控】「${label}」的验证页被关掉了，这次采集先停下。`);
        return false;
      }
      current = await state(tab).catch(() => current);
      if (ready(current)) {
        log('passed', { via: 'manual' });
        await tell(`【整店监控】「${label}」验证已通过，继续采集。`);
        return true;
      }
      if (!reminded && Date.now() - waitStart >= REMIND_MIN * 60000) {
        reminded = true;
        const left = Math.max(1, Math.round((until - Date.now()) / 60000));
        await tell(`【整店监控】「${label}」还在等验证（已等 ${REMIND_MIN} 分钟，再过 ${left} 分钟没完成就停下）。\nVNC：${VNC_URL}`);
      }
    }
    log('timeout');
    await tell(`【整店监控】「${label}」等了 ${WAIT_MIN} 分钟验证没完成，这次采集先停下。`);
    return false;
  } catch (e) {
    log('error', { reason: e.message });
    return false;
  } finally {
    if (touch) await touchMode(tab, false);   // 恢复：后面采集还要靠鼠标滚轮往下滑
    tab.captchaWaitMs = (tab.captchaWaitMs || 0) + Date.now() - started;
  }
}
async function check(tab, onCaptcha, label) {
  const s = await state(tab);
  if (s.netError) { const e = new Error('proxy_error'); e.code = 'PROXY_ERROR'; throw e; }
  if (s.captcha || !ready(s)) {
    if (!(await waitCaptcha(tab, onCaptcha, label))) {
      const e = new Error('captcha_timeout'); e.code = 'CAPTCHA_TIMEOUT'; throw e;
    }
    return true;
  }
  return false;
}
module.exports = { STATE, state, ready, waitCaptcha, check, WAIT_MIN };
