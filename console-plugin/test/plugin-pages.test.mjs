// 三页拼成一个插件以后：谁能动顶栏、弹窗里取的是哪个弹窗、数据走哪个接口。整套页面脚本放进假的中控台里跑。
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { fakeHost, readUi } from './pages.mjs';

const SCRIPTS = ['quota.js', 'window-detail.js', 'work.js', 'workbench.js', 'board-steps.js', 'board-drag.js', 'board.js', 'dispatch.js', 'main.js']; // 和说明里的次序一样
const EMPTY = { tasks: { state: 'up', alerts: [], tasks: [] }, state: { ok: true, agents: [], rev: 1, epoch: 'e' }, changes: { ok: true, epoch: 'e', quota: 1, tasks: { rev: 0, all: false, tasks: [] } } };
const settle = async () => { for (let i = 0; i < 10; i++) await turn(); };

function plugin(answers = {}) {
  const elements = {}, timers = [], sent = [], seen = { page: 'status' };
  const element = () => ({ listeners: {}, innerHTML: '', style: {}, children: [], addEventListener(type, fn) { this.listeners[type] = fn; }, classList: { add() {}, remove() {}, toggle() {} },
    querySelector: () => null, querySelectorAll: () => [] });
  const document = { hidden: false, addEventListener() {}, querySelector: () => null, getElementById: (id) => elements[id] ??= element() };
  const answer = async (path, body) => { sent.push([path, body]); return { ...EMPTY, ...answers }[path.split('?')[0]] ?? { ok: true }; };
  const host = fakeHost({ view: (id) => document.getElementById('view-' + id), data: { get: answer, post: answer } }, seen);
  const window = { addEventListener() {}, matchMedia: () => ({ matches: false }), Console: { register(id, factory) { window.id = id; window.made = factory(host); } } };
  const context = { console, document, window, crypto, setTimeout: () => 0, clearTimeout() {}, setInterval: (fn, ms) => timers.push({ fn, ms }) };
  for (const name of SCRIPTS) runInNewContext(readUi(name), context);
  window.made.init();
  window.made.start();
  return { made: window.made, seen, sent, timers, elements };
}

test('定时任务和轻唤醒走插件接口，转义名称，关闭时不能试唤醒', async () => {
  const { made, sent, elements } = plugin({
    dispatch: { accounts: [], prompts: [], recent: [], refusals: [] },
    cron: [{ id: 'task', name: '<img src=x>', category: '检查', expr: '0 8 * * *', lastStatus: 'overlap_skipped' }],
    wakeup: { enabled: false, accounts: [{ account: 'demo', enabled: false, time: '08:00' }] }
  });
  await made.pages.dispatch.enter();
  await settle();
  const view = elements['view-dispatch'];
  assert.match(view.innerHTML, /上一轮还没结束/);
  assert.doesNotMatch(view.innerHTML, /<img src=x>/);
  assert.match(view.innerHTML, /data-cron="wake" disabled/);
  assert.match(view.innerHTML, /服务商/);
  view.listeners.click({ target: { closest: () => ({ dataset: { cron: 'run-now' }, closest: () => ({ dataset: { job: 'task' } }) }) } });
  await settle();
  assert.ok(sent.some(([key, body]) => key === 'cron' && body?.action === 'run-now' && body.id === 'task'));
});

test('停在额度页或派活页时，工作台的定时更新不改小标签；回到工作台才改', async () => {
  const { seen, timers } = plugin({ 'window-map': { ok: true, source: 'live', payload: { at: Date.now(), items: [] } } });
  await settle();
  const tick = async () => { for (const timer of timers) timer.fn(); await settle(); };
  assert.ok(timers.some((timer) => timer.ms === 1000));
  for (const page of ['status', 'dispatch']) {
    seen.page = page;
    seen.topbar.pill = '原样';
    seen.topbar.actions = '原样';
    await tick();
    assert.deepEqual({ ...seen.topbar }, { pill: '原样', actions: '原样' }, page);
  }
  seen.page = 'map';
  await tick();
  assert.match(seen.topbar.pill.text, /^更新于 /);
  assert.equal(seen.topbar.pill.tone, 'live');
});

test('停在工作台时，额度的新数据和派活页读完都不改顶栏，小标签只有工作台自己的', async () => {
  const { made, seen } = plugin({ 'window-map': { ok: true, source: 'live', payload: { at: Date.now(), items: [] } }, dispatch: { accounts: [], prompts: [], recent: [], refusals: [] } });
  await settle();
  seen.page = 'map';
  seen.topbar = {};
  made.onState({});
  made.afterState();
  await made.pages.dispatch.enter();
  await settle();
  assert.ok(!('actions' in seen.topbar));
  assert.match(seen.topbar.pill?.text ?? '更新于 ', /^更新于 /);
});

test('账号总登记变了就不强制地重查一次额度', async () => {
  const { made, sent } = plugin();
  await settle();
  sent.length = 0;
  made.onAccounts([]);
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['refresh', { fresh: false }], ['state', null]]);
});

const TASK = { id: '11111111-aaaa', name: '在跑的活', parent: 'a', client: 'claude', account: 'x', createdAt: 1, unread: 0, sessionId: 's', status: { code: 'running', label: '在做', since: 1 } };
const DETAIL = { ...TASK, permissions: [{ id: 'p1', questions: [], tool: 'Bash' }], runList: [], refusals: [], messages: [], result: { text: '' }, prompt: '' };

async function opened() {
  const p = plugin({ tasks: { state: 'up', alerts: [], tasks: [TASK] }, 'tasks/show': { task: DETAIL }, 'tasks/process': { entries: [] }, 'tasks/takeover': { line: 'resume' } });
  await settle();
  p.made.api.openTask(TASK.id);
  await settle();
  p.act = (name) => p.elements['view-map'].listeners.click({ stopPropagation() {}, target: { closest: (s) => (s === '[data-act]' ? { getAttribute: () => name } : null) } });
  return p;
}

test('跳到任务会翻到工作台；接管从自己的弹窗里取选项，做完关掉的也是它', async () => {
  const { act, seen, sent } = await opened();
  assert.equal(seen.page, 'map');
  act('takeover');
  const [dialog] = seen.dialogs;
  dialog.content.querySelector = (s) => (s === '[name="how"]:checked' ? { value: 'copy' } : null);
  await dialog.submit.run(dialog);
  assert.deepEqual({ ...sent.find(([path]) => path === 'tasks/takeover')[1] }, { task: TASK.id, open: false });
  assert.equal(dialog.closed, true);
});

test('在任务里直接作答：条目不写是谁的，由中控台认到本插件名下；答案走本插件的接口', async () => {
  const { act, seen } = await opened();
  let press;
  const button = { addEventListener(type, fn) { press = fn; } };
  seen.dialogs.push = function (dialog) { dialog.content.querySelectorAll = (s) => (s === '[data-todo]' ? [button] : []); return Array.prototype.push.call(this, dialog); };
  act('answer');
  press();
  const [{ item, done }] = seen.performed;
  assert.ok(!('source' in item));
  assert.equal(seen.kinds[item.kind].request('allow', item, null, null).path, '/api/plugins/herdwarden/data/tasks/permit');
  done();
  assert.equal(seen.dialogs[0].closed, true);
});

test('派活页的自定义时间和改提示词走「添加 Agent」那个弹窗，附带自己的字段', async () => {
  const account = { id: 'k', client: 'kimi', vendor: 'Kimi', label: 'km1', command: 'km1', dispatch: 'auto', canDispatch: true, available: true, autoPick: true, blocked: '', quota: [] };
  const { made, seen, elements } = plugin({ dispatch: { accounts: [account], prompts: [{ id: 'rules', title: '总规则', text: '' }], recent: [], refusals: [] } });
  seen.page = 'dispatch';
  await made.pages.dispatch.enter();
  assert.deepEqual({ ...seen.topbar.pill }, { text: '1 个账号可自动派活', tone: '' });
  const click = (attr, value) => elements['view-dispatch'].listeners.click({ preventDefault() {}, target: { closest: (s) => (s === `[${attr}]` ? { getAttribute: () => value } : null) } });
  click('data-schedule', 'k');
  click('data-edit-prompt', 'rules');
  const [hours, prompt] = JSON.parse(JSON.stringify(seen.asks));
  assert.deepEqual([hours.body, hours.preferred, hours.draft, hours.now], [{ schedule: 'k' }, 'k', 'k', '一直是「自动」']);
  assert.match(hours.title, /^自定义时间 · .*km1/);
  assert.deepEqual([prompt.body, prompt.draft, prompt.title], [{ prompt: 'rules' }, 'rules', '改提示词 · 总规则']);
});

test('窗口告知的两个按钮走本插件的接口', async () => {
  const { seen } = plugin();
  await settle();
  const item = { kind: 'window', id: 'window:abc', title: '甲没关掉', text: '请检查', pane: null };
  assert.doesNotMatch(seen.card(item), /跳到窗口/);
  assert.match(seen.card(item), /知道了/);
  assert.match(seen.card({ ...item, pane: 'w1:p2' }), /跳到窗口/);
  const ask = (action) => { const r = seen.kinds.window.request(action, { notice: 'abc', pane: 'w1:p2' }); return [r.path, { ...r.body }]; };
  assert.deepEqual(ask('jump'), ['/api/plugins/herdwarden/data/focus-window', { paneId: 'w1:p2' }]);
  assert.deepEqual(ask('dismiss'), ['/api/plugins/herdwarden/data/notices/dismiss', { id: 'abc' }]);
});

test('插件启动后在额度读完后才后台预读派活数据、定时任务和看板', async () => {
  let releaseState;
  const order = [];
  const elements = {}, seen = { page: 'status' };
  const element = () => ({ listeners: {}, innerHTML: '', style: {}, children: [], addEventListener(type, fn) { this.listeners[type] = fn; }, classList: { add() {}, remove() {}, toggle() {} }, querySelector: () => null, querySelectorAll: () => [] });
  const document = { hidden: false, addEventListener() {}, querySelector: () => null, getElementById: (id) => elements[id] ??= element() };
  const data = {
    get: async (path) => {
      const key = path.split('?')[0];
      order.push(key);
      if (key === 'state') return new Promise((r) => { releaseState = () => r(EMPTY.state); });
      if (key === 'dispatch') return { accounts: [], prompts: [], recent: [], refusals: [] };
      if (key === 'cron') return [];
      if (key === 'wakeup') return { enabled: false, accounts: [] };
      if (key === 'board') return { ok: true, lanes: [{ id: 'other', name: '其余', note: '' }], global: { lanes: {} }, windows: {}, rev: 'r1', pool: [], defaults: {}, advice: {}, live: {} };
      return EMPTY[key] ?? { ok: true };
    },
    post: async () => ({ ok: true })
  };
  const host = fakeHost({ view: (id) => document.getElementById('view-' + id), data }, seen);
  const window = { addEventListener() {}, matchMedia: () => ({ matches: false }), Console: { register(id, factory) { window.made = factory(host); } } };
  const context = { console, document, window, crypto, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0 };
  for (const name of SCRIPTS) runInNewContext(readUi(name), context);
  window.made.init();
  window.made.start();
  await settle();
  assert.deepEqual(order.filter((x) => ['state', 'dispatch', 'cron', 'wakeup', 'board'].includes(x)), ['state']);
  releaseState();
  await settle();
  const after = order.filter((x) => ['dispatch', 'cron', 'wakeup', 'board'].includes(x));
  assert.ok(after.includes('dispatch') && after.includes('cron') && after.includes('wakeup') && after.includes('board'));
});

test('工作台启动后第一次就读实时窗口，读到以后人不在这一页才改读缓存', async () => {
  const { sent, timers } = plugin({ 'window-map': { ok: true, source: 'live', payload: { at: Date.now(), accounts: [], items: [] }, collab: { tells: [], pending: [] } } });
  await settle();
  const maps = () => sent.map(([path]) => path).filter((path) => path.startsWith('window-map'));
  assert.deepEqual(maps(), ['window-map?live=1']);
  timers.forEach((t) => t.fn());
  await settle();
  assert.deepEqual(maps(), ['window-map?live=1', 'window-map']);
});
