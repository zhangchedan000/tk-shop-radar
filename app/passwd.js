#!/usr/bin/env node
'use strict';
// 设置 / 修改 TK 店铺雷达面板的登录密码（输入时不显示）。改密码后所有已登录的设备都要重新登录。
const fs = require('fs');
const crypto = require('crypto');
const readline = require('readline');
const { DATA, PANEL_URL } = require('./lib');
const FILE = require('path').join(DATA, 'auth.json');

function ask(q) {
  return new Promise(res => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = s => { if (s.startsWith(q)) process.stdout.write(q); };
    rl.question(q, a => { rl.close(); process.stdout.write('\n'); res(a); });
  });
}
(async () => {
  const a = await ask('新密码（至少 8 位）：');
  if (a.length < 8) { console.log('太短了，至少 8 位'); process.exit(1); }
  const b = await ask('再输一遍：');
  if (a !== b) { console.log('两次不一样，没有保存'); process.exit(1); }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(a, salt, 64);
  fs.writeFileSync(FILE, JSON.stringify({ salt: salt.toString('hex'), hash: hash.toString('hex'), v: Date.now() }));
  fs.chmodSync(FILE, 0o600);
  console.log('密码已保存。打开 ' + PANEL_URL + ' 用新密码登录。');
})();
