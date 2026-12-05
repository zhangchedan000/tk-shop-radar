'use strict';
// 测试用：不开浏览器、不访问 TikTok，采集函数返回假数据；等待时间缩短 1000 倍。
// 用法：node -r ./test/fake-browser.js app/job.js daily
const path = require('path');
const lib = require(path.join(__dirname, '../app/lib.js'));
const realSleep = lib.sleep;
lib.sleep = ms => realSleep(Math.min(ms / 1000, 200));
const day = Number((lib.dataDate() || '').slice(8, 10)) || 1;
// 假浏览器标签：单品页
lib.Tab = class FakeTab {
  static async open() { return new FakeTab(); }
  async navigate(url) { this.pid = (String(url).match(/(\d{15,22})/) || [])[1]; }
  async eval() {
    const sold = 500 + Number(this.pid.slice(-2)) * 3 + day * 7;
    return JSON.stringify({ url: 'https://shop.tiktok.com/view/product/' + this.pid, title: 'Fake single ' + this.pid,
      body: `Fake single ${this.pid}\n${sold} sold\n$12.34`, product: { '@type': 'Product', name: 'Fake single ' + this.pid, offers: { price: '12.34' } },
      og_title: '', og_image: '', price_text: '$12.34', exact_sold: null });
  }
  async send() { return {}; }
  async close() {}
};
// 假店铺页
const crawlMod = require(path.join(__dirname, '../app/crawl.js'));
crawlMod.crawl = async (shop, { limit } = {}) => {
  if (process.env.FAKE_CAPTCHA_SHOP && String(shop.id) === process.env.FAKE_CAPTCHA_SHOP) return { ok: false, status: 'captcha_timeout' };
  if (process.env.FAKE_FAIL_SHOP && String(shop.id) === process.env.FAKE_FAIL_SHOP) return { ok: true, status: 'empty', items: new Map(), header: {}, full: true, views: [] };
  const n = Math.min(limit || 30, 30), items = new Map();
  for (let i = 1; i <= n; i++) {
    const id = String(1730000000000000000n + BigInt(shop.id) * 1000n + BigInt(i));
    items.set(id, { id, title: `Shop ${shop.id} item ${i}`, url: 'https://shop.tiktok.com/us/pdp/' + id, image: '', rating: 4.5,
      sold: 100 * shop.id + i * 10 + day * (i % 5), sold_text: null, price_min: 9.99, price_max: 9.99, price_orig: null, rank: i, cats: new Set(['Fake']), imgs: [] });
  }
  return { ok: true, status: 'ok', header: { name: shop.name, sold: `${shop.id}.5K`, followers: '1K' }, items, full: !limit, mb: 0.1, views: [[limit ? `前 ${limit}` : '全店', n]] };
};
