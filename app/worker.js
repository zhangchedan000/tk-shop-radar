#!/usr/bin/env node
'use strict';
// 采集机（config/tk-shop.env 里 TKSHOP_ROLE=worker）：没有面板和数据库，
// 每天从主机领分给自己的店铺和单品，用本机的 Chrome + 本机的代理（另一个 IP）采集，采到一个交回主机一个。
// 验证码提醒等飞书消息由主机代发（采集机不用配飞书）。
//
// 用法：
//   node worker.js daily       每天定时采集（和主机同一时间，美西 00:30）
//   node worker.js heartbeat   报到（定时每 10 分钟一次），主机据此知道这台在线、给它分活
//   node worker.js check       检查能不能连上主机
//   node worker.js test <店铺链接> [商品ID]   试采：用本机浏览器和代理抓一家店（和一个单品），只打印结果，不交给主机、不写数据
const os = require('os');
const { ROLE, NODE_NAME, MAIN_URL, VNC_URL, callMain, sleep, withLock, notify, Tab } = require('./lib');
const { crawl } = require('./crawl');
const { readOne } = require('./singles');

const GAP_MIN = Number(process.env.SINGLE_GAP_MIN || 15), GAP_MAX = Number(process.env.SINGLE_GAP_MAX || 40);
const info = status => ({ status, host: os.hostname(), node: process.version, at: new Date().toISOString() });
const heartbeat = status => callMain('/api/node/heartbeat', { info: info(status) }, { timeout: 20000 });
// 交数据给主机：失败了隔一会儿再试，最多 5 次；还不行就记下来跳过这一项，不让整天的采集停掉
async function submit(body) {
  for (let i = 1; ; i++) {
    try { return await callMain('/api/node/result', body, { timeout: 120000 }); }
    catch (e) {
      if (i >= 5) { console.error(JSON.stringify({ submit_failed: body.kind, id: body.id, error: e.message })); return { ok: false, error: e.message }; }
      await sleep(i * 15000);
    }
  }
}

// 采集结果转成能发给主机的格式（Map / Set → 数组；商品图候选列表不用传）
const pack = res => ({
  ok: !!res.ok, status: res.status, error: res.error, header: res.header || null, full: !!res.full, mb: res.mb, views: res.views,
  cats: res.cats || null, zeroDropped: res.zeroDropped,
  items: res.items ? [...res.items.values()].map(({ imgs, cats, ...it }) => ({ ...it, cats: [...(cats || [])] })) : [],
});

async function daily() {
  let got = withLock('crawl');
  for (let i = 0; !got && i < 360; i++) { await sleep(60000); got = withLock('crawl'); }
  if (!got) { console.log('等了 6 小时还有别的采集在跑，放弃'); return; }
  await heartbeat('starting');
  const hb = setInterval(() => heartbeat('running').catch(() => {}), 5 * 60000);   // 采集中每 5 分钟报一次，主机就不会当它掉线
  try {
    // 1) 店铺
    const t = await callMain('/api/node/tasks?phase=shops');
    const date = t.date;
    console.log(JSON.stringify({ date, machine: t.machine, shops: t.shops.length }));
    let stopped = false;
    for (let i = 0; i < t.shops.length; i++) {
      const shop = t.shops[i];
      if (i > 0) await sleep((40 + Math.random() * 50) * 1000);
      const onCaptcha = async (label, inf = {}) => notify(`【整店监控·${NODE_NAME}】采集「${label}」时遇到 TikTok 验证码，自动验证未完成，已暂停等待人工处理。\n请到这台采集机的 VNC 手动完成验证：${VNC_URL}\n完成后会自动继续（最多等 ${inf.waitMin ?? 90} 分钟）。`);
      let res;
      for (let attempt = 0; ; attempt++) {   // 读到 0 款隔几分钟再试，最多再试 2 次（和主机一样）
        try { res = await crawl(shop, { onCaptcha, limit: shop.limit }); } catch (e) { res = { ok: false, status: 'error', error: String(e.message).slice(0, 300) }; }
        if (res.status !== 'empty' || attempt >= 2) break;
        console.log(JSON.stringify({ shop: shop.id, status: 'empty', retry: attempt + 1 }));
        await sleep((180 + Math.random() * 120) * 1000);
      }
      const r = await submit({ date, kind: 'shop', id: shop.id, res: pack(res) });
      console.log(JSON.stringify(r));
      if (res.status === 'captcha_timeout') {   // 没人处理验证码：剩下的今天先不采
        stopped = true;
        for (const s of t.shops.slice(i + 1)) await submit({ date, kind: 'shop', id: s.id, res: { ok: false, status: 'skipped_captcha' } });
        break;
      }
    }
    // 2) 单品（店铺页当天已经读到的，主机会直接跳过，不再分给这里）
    if (!stopped) {
      const s = await callMain(`/api/node/tasks?phase=singles&date=${date}`);
      console.log(JSON.stringify({ singles: s.pids.length }));
      if (s.pids.length) {
        const onCaptcha = async (label, inf = {}) => notify(`【单品监控·${NODE_NAME}】读取「${label}」时遇到 TikTok 验证码，自动验证未完成，已暂停等待人工处理。\n请到这台采集机的 VNC 手动完成验证：${VNC_URL}\n完成后会自动继续（最多等 ${inf.waitMin ?? 90} 分钟）。`);
        const tab = await Tab.open();
        let keepTab = false;
        try {
          for (let i = 0; i < s.pids.length; i++) {
            const pid = s.pids[i];
            if (i > 0) await sleep((GAP_MIN + Math.random() * (GAP_MAX - GAP_MIN)) * 1000);
            let r, status;
            try { r = await readOne(tab, pid, onCaptcha); status = r.status; }
            catch (e) {
              if (e.code === 'CAPTCHA_TIMEOUT') {
                keepTab = true;
                await submit({ date, kind: 'single', id: pid, status: 'captcha_timeout' });
                for (const rest of s.pids.slice(i + 1)) await submit({ date, kind: 'single', id: rest, status: 'skipped_captcha' });
                break;
              }
              status = 'error';
            }
            await submit({ date, kind: 'single', id: pid, status, r: r || null });
          }
        } finally { if (!keepTab) await tab.close(); }
      }
    }
    await callMain('/api/node/done', { date, info: info('done') });
    console.log('done');
  } finally { clearInterval(hb); }
}

// 试采：不需要主机，确认这台的浏览器、代理、过滑块都正常
async function trial(url, pid) {
  if (!url) { console.log('用法：node worker.js test <店铺链接> [商品ID]'); return; }
  const m = String(url).match(/\/store\/([^/?#]+)\/(\d+)/);
  const shop = { id: 0, seller_id: m ? m[2] : '', slug: m ? m[1] : 'test', name: m ? m[1] : 'test', url, mine: 0, settings: '{}' };
  const t0 = Date.now();
  const res = await crawl(shop, { limit: 20, onCaptcha: async label => console.log(`[验证码] ${label} 自动没过，请到本机 VNC 处理`) });
  console.log(JSON.stringify({ 店铺: shop.name, 状态: res.status, 读到: res.items ? res.items.size : 0, 用时秒: Math.round((Date.now() - t0) / 1000), 流量MB: res.mb, 店铺总销量: res.header && res.header.sold }));
  for (const it of [...(res.items || new Map()).values()].slice(0, 5)) console.log(`  #${it.rank} 已售 ${it.sold} $${it.price_min}  ${String(it.title || '').slice(0, 50)}`);
  if (pid) {
    const tab = await Tab.open();
    try { const r = await readOne(tab, String(pid), async label => console.log(`[验证码] ${label} 自动没过`)); console.log(JSON.stringify({ 单品: pid, 状态: r.status, 已售: r.sold, 价格: r.price_min, 标题: String(r.title || '').slice(0, 50) })); }
    finally { await tab.close(); }
  }
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'test') return trial(process.argv[3], process.argv[4]);   // 试采不需要设成采集机
  if (ROLE !== 'worker') { console.log('这台不是采集机：在 config/tk-shop.env 里设 TKSHOP_ROLE=worker'); process.exit(1); }
  if (cmd === 'heartbeat') { await heartbeat('idle'); return; }
  if (cmd === 'check') { const r = await heartbeat('check'); console.log(`已连上主机 ${MAIN_URL}，本机名字 ${NODE_NAME}`, JSON.stringify(r)); return; }
  if (cmd === 'daily') return daily();
  console.log('用法：node worker.js daily | heartbeat | check');
}
main().then(() => process.exit(0)).catch(async e => {
  console.error(e);
  await notify(`【采集机 ${NODE_NAME}】任务出错：${e.message || e}`).catch(() => {});
  process.exit(1);
});
