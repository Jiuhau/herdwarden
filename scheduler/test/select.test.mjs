import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeEnv } from './env.mjs';
import { Accounts } from '../lib/accounts.mjs';

const e = await makeEnv(); test.after(() => e.clean());
const WED = Date.parse('2026-12-16T12:00:00+08:00'), FRI = Date.parse('2026-12-18T12:00:00+08:00');
const at = (now) => new Accounts(e.settings, { now: () => now });
const base = { client: 'claude', model: 'haiku', effort: 'none', category: 'general' };
const code = (a, want, c, ctx) => { try { a.select(want, ctx); } catch (x) { assert.equal(x.code, c, x.message); assert.ok(Array.isArray(x.options), '要附可用名单'); return x; } assert.fail('应当被拒：' + c); };
const a = new Accounts(e.settings);

test('低余额策略只接受用户指定账号模型的单次授权，自动选择过滤长期 skip', () => {
  e.quota();
  const q = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8'));
  q.accounts['c-two'].windows[1].remainingPercent = 5.71;
  q.accounts['c-two'].windows[1].resetsAt = Date.now() + 864e5;
  fs.writeFileSync(e.settings.quota, JSON.stringify(q));
  assert.equal(a.select(base).account, 'c-one');
  const want = {...base, account:'c-two', chosenBy:'user', allowSkip:true, userQuote:'我授权了 去测'};
  code(a, want, 'QUOTA');
  const permit = {account:'c-two',model:'haiku',quote:want.userQuote,userTurn:'u'};
  assert.equal(a.select(want,{skipAuthorization:permit}).account,'c-two');
  for (const change of [{model:'sonnet',effort:'high'},{chosenBy:'main'}])
    code(a,{...want,...change},'QUOTA',{skipAuthorization:permit});
  code(a,want,'UNAVAILABLE',{skipAuthorization:permit,paused:{'c-two':'paused'}});
  e.quota({'c-two':0}); code(a,want,'UNAVAILABLE',{skipAuthorization:permit});
  e.quota();
});

test('AI、模型、档位缺哪个说哪个', () => {
  assert.match(code(a, { category: 'x' }, 'MISSING').message, /AI、模型、档位/);
  assert.match(code(a, { ...base, effort: undefined, model: 'sonnet' }, 'MISSING').message, /缺：档位/);
  code(a, { ...base, effort: 'high' }, 'EFFORT'); code(a, { ...base, model: 'sonnet', effort: 'ultra' }, 'EFFORT');
  code(a, { ...base, model: '没有的' , effort: 'low' }, 'MODEL'); code(a, { ...base, client: 'nobody' }, 'CLIENT');
});
test('没指定账号：在自动的号里挑最紧的那个周期剩得多的', () => {
  e.quota({ 'c-one': 30, 'c-two': 70, 'c-named': 99 });
  const r = a.select(base); assert.equal(r.account, 'c-two'); assert.match(r.how, /额度最多/);
});
test('点名才用的号：没有用户原话就拒，有就用', () => {
  code(a, { ...base, account: 'c-named' }, 'NAMED');
  assert.equal(a.select({ ...base, account: 'c-named', userQuote: '用第二个号' }).account, 'c-named');
});
test('停用、没额度、暂停的都拒；选的用不了不自动换', () => {
  code(a, { ...base, account: 'c-off' }, 'UNAVAILABLE');
  e.quota({ 'c-one': 0.4, 'c-two': 70 });
  assert.match(code(a, { ...base, account: 'c-one' }, 'UNAVAILABLE').message, /额度用完/);
  assert.match(code(a, { ...base, account: 'c-two' }, 'UNAVAILABLE', { paused: { 'c-two': '验收没过' } }).message, /验收没过/);
  e.quota({ 'c-one': 0, 'c-two': 0 }); code(a, base, 'UNAVAILABLE');
  e.quota({ 'c-one': 5, 'c-two': 6 }); code(a, base, 'QUOTA');
  e.quota();
});
test('停掉登记里的号立即生效；过了重置点的旧读数不算数', () => {
  const x = e.registry.accounts.find((i) => i.id === 'c-two'); x.dispatch = 'off'; e.saveRegistry();
  assert.equal(new Accounts(e.settings).select(base).account, 'c-one');
  x.dispatch = 'auto'; e.saveRegistry();
  const q = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')); q.accounts['c-one'].windows.forEach((w) => { w.remainingPercent = 0; w.resetsAt = Date.now() - 1000; }); fs.writeFileSync(e.settings.quota, JSON.stringify(q));
  assert.equal(new Accounts(e.settings).quota('c-one').state, 'unknown'); e.quota();
});
test('公司号规则：名单设成自动哪天都直接用，点名才用要点名并确认', () => {
  for (const id of ['c-one', 'c-two']) e.registry.accounts.find((i) => i.id === id).confirmRule = 'beijing-fri-sat-or-confirmed'; e.saveRegistry();
  const q = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')); for (const r of Object.values(q.accounts)) { r.observedAt = WED; r.windows.forEach((w) => { w.resetsAt = FRI + 1e9; }); } fs.writeFileSync(e.settings.quota, JSON.stringify(q));
  const named = (dispatch) => { for (const id of ['c-one', 'c-two']) e.registry.accounts.find((i) => i.id === id).dispatch = dispatch; e.saveRegistry(); };
  const before = process.env.AGENTS_REGISTRY_FILE; process.env.AGENTS_REGISTRY_FILE = e.settings.registry; // 要不要确认按账号名单算，指到测试名单
  try {
    for (const now of [WED, FRI]) assert.ok(at(now).select(base).account);
    named('named');
    const want = { ...base, account: 'c-one', userQuote: '用它' };
    for (const now of [WED, FRI]) { code(at(now), base, 'NAMED'); code(at(now), want, 'CONFIRM'); assert.ok(at(now).select({ ...want, companyConfirmed: true }).account); }
  } finally { named('auto'); if (before === undefined) delete process.env.AGENTS_REGISTRY_FILE; else process.env.AGENTS_REGISTRY_FILE = before; }
});
test('自定义时间到点换档，公司号设了就不用再确认', () => {
  const one = e.registry.accounts.find((i) => i.id === 'c-one'), two = e.registry.accounts.find((i) => i.id === 'c-two');
  two.dispatch = 'off'; one.schedule = { rules: [{ days: [3], mode: 'auto' }, { days: [4], mode: 'off' }], otherwise: 'named', text: '周三 自动；周四 停用；其他时间点名才用' }; e.saveRegistry();
  const THU = WED + 864e5;
  assert.equal(at(WED).select(base).account, 'c-one');
  assert.match(code(at(THU), { ...base, account: 'c-one', userQuote: '用它' }, 'UNAVAILABLE').message, /自定义时间/);
  code(at(FRI), base, 'NAMED'); assert.equal(at(FRI).select({ ...base, account: 'c-one', userQuote: '用它' }).account, 'c-one');
  assert.ok(at(THU).usable().some((i) => i.id === 'c-one'), '临时停用不拆接入');
  two.dispatch = 'auto'; delete one.schedule; e.saveRegistry();
});
test('要现问的模型清单在后台读：读完前标明，读不到就不可用', async () => {
  let give; const slow = new Accounts(e.settings, { listModels: (i, c) => i.id === 'c-one' ? new Promise((r) => { give = r; }) : i.id === 'c-two' ? Promise.reject(new Error('x')) : c.models.map((m) => ({ model: m.id, efforts: m.efforts })) });
  const of = (id) => slow.options().find((o) => o.account === id);
  assert.match(of('c-one').blocked, /正在读/); give([{ model: 'haiku', efforts: [] }]); await slow.ready();
  assert.equal(of('c-one').available, true); assert.match(of('c-two').blocked, /读不到/);
});
