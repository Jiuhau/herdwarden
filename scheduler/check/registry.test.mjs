// 本机的账号名单读得出、登记的启动入口都在。只读，不起任何客户端。升级自检时跑，不在普通测试里。
import './local.mjs';
import '../test/setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Accounts, launchCommand } from '../lib/accounts.mjs';
import { loadSettings } from '../lib/settings.mjs';

test('真实总登记能读，正式入口都在', () => {
  const real = new Accounts(loadSettings(), { listModels: () => [] });
  const list = real.usable(); assert.ok(list.length >= 4);
  for (const i of list) assert.ok(launchCommand(i).length, i.id);
  for (const i of list.filter((i) => i.dispatch === 'off')) assert.equal(real.options().find((o) => o.account === i.id).blocked, '已停用');
});
