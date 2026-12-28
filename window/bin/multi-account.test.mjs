// 同家多个自动号：没同意、同意、撤销三种情况下，窗口这边怎么挑号、换号、交接。
import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sandboxRegistry } from './agents-registry.fixture.mjs';
import { defaultAccount, permissionNow } from './agents-registry.mjs';
import { catalog, chooseRoute } from './dispatch-launch.mjs';
import { selectHandoffAccount } from '../skills/handoff/scripts/handoff-pool.mjs';
import { agree, revoke } from '../../src/multi-account.mjs';

// 自己的数据目录，不和同时跑的别的测试共用同意记录
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-account-'));
process.env.HERDWARDEN_HOME = dir;
const box = sandboxRegistry(dir);
process.env.AGENTS_REGISTRY_FILE = box.file;
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const FIRST = 'main-agy', SECOND = 'team-agy', MODEL = 'gemini-4-neon';
const window = (left) => ({ status: 'known', remainingPercent: left });
const rows = (left) => Object.entries(left).map(([id, n]) => ({ id, tool: 'agy', available: n > 0, reason: n > 0 ? null : '周额度耗尽', fiveHour: window(n), weekly: window(n), longPeriod: 'week' }));
const reading = (left) => ({ status: 'ok', observedAt: Date.now(), windows: [{ label: '周', state: 'known', remainingPercent: left, resetsAt: Date.now() + 86400_000 }] });
const list = (left) => catalog('ui', { refresh: () => {}, models: (client) => client === 'agy' ? [{ model: MODEL, efforts: ['high'] }] : [],
  book: () => ({ accounts: Object.fromEntries(Object.entries(left).map(([id, n]) => [id, reading(n)])), problem: null }) });
const pick = (left, request = {}) => chooseRoute('ui', { model: MODEL, effort: 'high', ...request }, list(left)).accountId;
const states = [['没同意', () => {}], ['同意', () => agree('agy')], ['撤销', () => revoke('agy')]];

test('开窗挑号：没同意只用排第一的；点名附原话照用', () => {
  for (const [name, change] of states) {
    change();
    const agreed = name === '同意';
    assert.equal(permissionNow(FIRST), 'auto', name);
    assert.equal(permissionNow(SECOND), agreed ? 'auto' : 'named', name);
    assert.equal(defaultAccount('agy'), FIRST, name);
    const notice = (id) => list({ [FIRST]: 30, [SECOND]: 80 }).options.find((o) => o.account === id).notice;
    assert.equal(notice(FIRST), undefined, name);
    if (agreed) assert.equal(notice(SECOND), undefined); else assert.match(notice(SECOND), /只自动用 main-agy.*agree agy/);
    assert.equal(pick({ [FIRST]: 30, [SECOND]: 80 }), agreed ? SECOND : FIRST, name);
    if (agreed) assert.equal(pick({ [FIRST]: 0, [SECOND]: 80 }), SECOND);
    else {
      assert.throws(() => pick({ [FIRST]: 0, [SECOND]: 80 }), /额度用完/, name);
      assert.match(list({ [SECOND]: 80 }).options.find((o) => o.account === SECOND).notice, /agree agy/);
    }
    assert.equal(pick({ [FIRST]: 30, [SECOND]: 80 }, { account: SECOND, user_quote: '用第二个号' }), SECOND, name);
  }
});

test('续窗：原号用完时没同意不换到同家另一个；换到别家和指定账号不受影响', () => {
  const run = (left, order) => (_file, args) => args.includes('quota') ? { status: 0, stdout: JSON.stringify(rows(left)) }
    : { status: 0, stdout: JSON.stringify({ selected: { id: order[0] }, alternatives: order.slice(1).map((id) => ({ id })) }) };
  for (const [name, change] of states) {
    change();
    for (const [from, to] of [[FIRST, SECOND], [SECOND, FIRST]]) {
      const left = { [from]: 0, [to]: 80 }, go = (order, extra) => selectHandoffAccount('agy', 'ui', { sourceAccount: from, run: run(left, order), ...extra }).id;
      if (name === '同意') assert.equal(go([to]), to); else assert.throws(() => go([to]), /没有其他可用候选/, `${name} ${from}`);
      assert.equal(go(['main-codex']), 'main-codex', name);
      assert.equal(go([], { targetAccount: to }), to, name);
    }
  }
});

