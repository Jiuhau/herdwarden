import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { Server } from '../app/server.mjs';
import { loadSettings } from '../app/settings.mjs';
import { REPO, sandbox } from './helpers.mjs';

/** fetch 改不了 Host，这里直接用 http。 */
function ask(port, route, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/' + route, method, headers, agent: false }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, value: JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function running(t) {
  const box = await sandbox(t, { port: 0 });
  const settings = await loadSettings(box.env, path.join(REPO, 'console-plugin'));
  const server = await new Server(settings, { collector: async () => ({}) }).start({ background: false });
  t.after(() => server.close());
  const token = fs.readFileSync(settings.tokenFile, 'utf8');
  const call = (route, options = {}) => ask(server.port, route, { ...options, headers: { authorization: 'Bearer ' + token, ...options.headers } });
  return { server, settings, token, call };
}

test('只认带令牌、不是浏览器直接发来、指向本机的请求', async (t) => {
  const { server, token, call } = await running(t);
  assert.equal(server.http.address().address, '127.0.0.1');
  assert.equal((await call('health')).status, 200);
  assert.equal((await ask(server.port, 'health')).status, 401);
  assert.equal((await ask(server.port, 'health', { headers: { authorization: 'Bearer ' + 'x'.repeat(token.length) } })).status, 401);
  assert.equal((await call('health', { headers: { origin: 'http://127.0.0.1' } })).status, 403);
  assert.equal((await call('health', { headers: { host: 'example.com' } })).status, 403);
  assert.equal((await ask(server.port, 'shutdown', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await call('health')).status, 200); // 没令牌关不掉它
});

test('不认识的接口和读不懂的请求不执行', async (t) => {
  const { call } = await running(t);
  assert.equal((await call('nothing')).status, 404);
  assert.equal((await call('tasks/close', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await call('tasks/constructor', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await call('order', { method: 'POST', body: '[1]' })).status, 400);
  assert.equal((await call('order', { method: 'POST', body: '{' })).status, 400);
  assert.equal((await call('order', { method: 'POST', body: JSON.stringify({ order: 'x'.repeat(300_000) }) })).status, 413);
});

test('提醒记号：有动静就换，没动静不换', async (t) => {
  const { server, call } = await running(t);
  const first = (await call('alerts')).value;
  assert.deepEqual(first.pages, {});
  assert.equal((await call('alerts')).value.todo, first.todo);
  server.tasksChanged({ all: false, tasks: ['a'] });
  assert.notEqual((await call('alerts')).value.todo, first.todo);
  assert.deepEqual((await call('changes?since=0')).value.tasks, { rev: 1, all: false, tasks: ['a'] });
});

test('登录状态只回有没有登录；中控台的核对结果文件不再读', async (t) => {
  const { settings, call } = await running(t);
  assert.deepEqual((await call('sign-in')).value, { signedIn: null });
  fs.writeFileSync(settings.registry, JSON.stringify({ clients: [{ id: 'kimi', label: 'Kimi' }], accounts: [{ id: 'k', client: 'kimi', quotaSource: 'kimi-usages', home: 'x' }] }));
  fs.writeFileSync(path.join(settings.consoleData, 'billing-live.json'), JSON.stringify({ records: { k: { status: 'ok', periodEnd: '2099-01-02' } }, updatedAt: { k: 1 } }));
  const [card] = (await call('state')).value.agents;
  assert.deepEqual([card.tool, card.signedIn, card.plan, card.billing], ['kimi', false, '—', '—']);
});

test('窗口告知：进待处理、动铃铛记号，点了知道了就不再冒出来', async (t) => {
  const { server, settings, call } = await running(t);
  const { notices } = settings;
  assert.ok(notices.root.startsWith(path.dirname(settings.home)), '只能读这次测试自己的记录');
  const other = { id: 'alert:backend', kind: 'backend', title: '后台任务停摆了', text: '样例' };
  server.tasks.pendingTasks = async () => [other];
  const todo = async () => (await call('todo')).value;
  const stamp = async () => (await call('alerts')).value.todo;
  const dismiss = (id) => call('notices/dismiss', { method: 'POST', body: JSON.stringify({ id }) });
  const empty = await todo(), quiet = await stamp();
  assert.deepEqual(empty, { ok: true, items: [other] });

  const report = { kind: 'handoff-failed', text: '「甲」交接没成', window: { paneId: 'w1:p2' }, name: '甲' };
  const id = notices.put('handoff/w1:p2', report);
  const loud = await stamp();
  assert.notEqual(loud, quiet);
  const [first, item] = (await todo()).items;
  assert.deepEqual(first, other);
  assert.deepEqual({ ...item, at: typeof item.at }, { id: 'window:' + id, kind: 'window', notice: id, title: '「甲」没能交接工作', text: '请在原来的窗口里说「接着交接」。交接还没完成，工作留在原来的窗口。', pane: null, at: 'number' });

  assert.deepEqual((await dismiss(id)).value, { ok: true });
  assert.notEqual(await stamp(), loud);
  assert.deepEqual(await todo(), empty);
  notices.put('handoff/w1:p2', report); // 同一件事再报一遍
  assert.deepEqual(await todo(), empty);
});

test('告知读坏了只少告知，别的待处理和提醒照常', async (t) => {
  const { server, settings, call } = await running(t);
  const other = { id: 'alert:backend', kind: 'backend', title: '后台任务停摆了', text: '样例' };
  server.tasks.pendingTasks = async () => [other];
  const { root } = settings.notices;
  assert.ok(root.startsWith(path.dirname(settings.home)));
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'a'.repeat(24) + '.json'), '{坏的');
  assert.deepEqual((await call('todo')).value, { ok: true, items: [other] });
  fs.rmSync(root, { recursive: true });
  fs.writeFileSync(root, '这里本该是个文件夹');
  t.mock.method(console, 'error', () => {});
  assert.deepEqual((await call('todo')).value, { ok: true, items: [other] });
  assert.equal((await call('alerts')).status, 200);
  server.notices = { dismiss() { throw Object.assign(new Error('写不进去'), { code: 'EPERM' }); } };
  assert.equal((await call('notices/dismiss', { method: 'POST', body: JSON.stringify({ id: 'a'.repeat(24) }) })).status, 400);
});

test('窗口还在且没有换会话的证据就能跳转，隐藏事项不动铃铛', async t => {
  const { server, settings, call } = await running(t);
  server.tasks.pendingTasks = async () => [];
  settings.liveWindows = true;
  const window = { paneId: 'w1:p2', client: 'claude', sessionId: 'original' };
  const pane = { pane_id: window.paneId, agent: 'claude', agent_session: { kind: 'id', agent: 'claude', value: 'original' } };
  const panes = [pane];
  server.tasks.runHerdr = async args => {
    assert.deepEqual(args, ['pane', 'list']);
    return { panes };
  };
  const stamp = () => server.alerts().todo;
  const quiet = stamp();
  for (const kind of ['close-risk', 'tell-undelivered', 'quota-relay']) settings.notices.put(kind, { kind, text: '旧记录', window });
  assert.equal(stamp(), quiet);
  assert.deepEqual((await call('todo')).value.items, []);
  const jump = async () => (await call('todo')).value.items.map(item => item.pane);
  for (const kind of ['startup', 'handoff-broken']) {
    settings.notices.put(kind, { kind, text: '等待用户处理', window: { paneId: window.paneId } });
  }
  const present = [window.paneId, window.paneId];
  assert.deepEqual(await jump(), present);
  settings.notices.put('unsure', { kind: 'handoff-unsure', text: '会话不明', name: '甲', window });
  assert.deepEqual(await jump(), [...present, window.paneId]);
  delete pane.agent_session;
  assert.deepEqual(await jump(), [...present, window.paneId]);
  pane.agent_session = { kind: 'id', value: 'new' };
  assert.deepEqual(await jump(), [...present, null]);
  panes.length = 0;
  assert.deepEqual(await jump(), [null, null, null]);
  server.tasks.runHerdr = async () => { throw Error('读不到'); };
  assert.deepEqual(await jump(), [null, null, null]);
});

test('tasks/ack 路由已注册且成功后递增 bumps 并刷新提醒记号', async (t) => {
  const { server, call } = await running(t);
  const before = (await call('alerts')).value.todo;
  const bumpsBefore = server.bumps;
  server.tasks.ack = async (body) => {
    assert.deepEqual(body, { from: 'gone' });
    return { ok: true, count: 2 };
  };
  const res = await call('tasks/ack', { method: 'POST', body: JSON.stringify({ from: 'gone' }) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.value, { ok: true, count: 2 });
  assert.equal(server.bumps, bumpsBefore + 1);
  assert.notEqual((await call('alerts')).value.todo, before);
});

test('window-map 接口附带本沙盒内的互发流水与待投递摘要，不影响窗口列表', async (t) => {
  const { settings, call } = await running(t);
  fs.writeFileSync(settings.windowMap, JSON.stringify({ at: Date.now(), items: [{ id: 'w1:p1', name: '甲窗', workspace: 'demo' }] }));
  const tellsDir = path.join(settings.home, 'handoffs', '.window-tells');
  fs.mkdirSync(tellsDir, { recursive: true });
  fs.writeFileSync(path.join(tellsDir, 'history.jsonl'), JSON.stringify({
    at: 2000, id: 'h1', from: { paneId: 'w1:p1', sessionId: 's1', client: 'claude' }, fromName: '甲窗', fromWorkspace: 'demo',
    to: { paneId: 'w1:p2', sessionId: 's2', client: 'codex' }, toName: '乙窗', toWorkspace: 'demo', summary: '接口改好了', urgent: false, state: 'sent',
  }) + '\n');
  fs.writeFileSync(path.join(tellsDir, '000001-abcdef123456.json'), JSON.stringify({
    version: 1, seq: 1, id: 'abcdef123456', at: 3000, tries: 0,
    to: { paneId: 'w1:p2', sessionId: 's2', client: 'codex' }, toName: '乙窗', toWorkspace: 'demo',
    from: { paneId: 'w1:p1', sessionId: 's1', client: 'claude' }, fromName: '甲窗', fromWorkspace: 'demo',
    text: '【窗口消息·来自 甲窗】先别动同一文件', urgent: true, why: '对方输入框里有没发出去的字',
  }));
  const res = await call('window-map');
  assert.equal(res.status, 200);
  assert.equal(res.value.ok, true);
  assert.equal(res.value.payload.items.length, 1);
  assert.equal(res.value.collab.tells.length, 1);
  assert.equal(res.value.collab.tells[0].summary, '接口改好了');
  assert.equal(res.value.collab.pending.length, 1);
  assert.equal(res.value.collab.pending[0].summary, '先别动同一文件');
  assert.equal(res.value.collab.pending[0].urgent, true);
});
