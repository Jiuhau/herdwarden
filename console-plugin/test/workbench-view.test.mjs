// 工作台页：窗口按 Herdr 侧栏的顺序排；「已合并」的任务算结束。页面放进假环境里跑，不开浏览器。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { fakeHost, readUi as read } from './pages.mjs';

function view() {
  const elements = {};
  const element = () => ({ innerHTML: '', style: {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
  const document = { addEventListener() {}, querySelector: () => null, getElementById: (id) => elements[id] ??= element() };
  const c = { console, document, URLSearchParams, setTimeout, window: { addEventListener() {} } };
  const host = fakeHost({ view: element });
  runInNewContext(read('window-detail.js'), c);
  runInNewContext(read('work.js'), c);
  runInNewContext(read('workbench.js').replace('  return plugin;',
    '  renderSidebar = updateMapPill = renderMapAll = function () {};\n' +
    '  Object.assign(globalThis, { state, work, normalizeMapPayload, renderMapTree, computeMapVisible, accountEntries });\n  return plugin;'), c);
  c.window.HerdrPages.workbench(host);
  return { c, elements };
}

const tree = (c) => c.renderMapTree(c.computeMapVisible());
const listed = (c) => [...tree(c).matchAll(/data-window="([^"]+)"/g)].map((m) => m[1]);
// 名字的顺序和侧栏正好相反，按名字排蒙不对
const windows = [{ id: 'w4:p1', role: 'main', workspace: 'z-temp', name: '丙窗', status: '空闲', session: 'a', order: 0 },
  { id: 'w1:p1', role: 'standalone', workspace: 'm-game', name: '乙窗', status: '空闲', session: 'b', order: 1 },
  { id: 'wC:p1', role: 'standalone', workspace: 'a-tools', name: '甲窗', status: '空闲', session: 'c', order: 2 }];
const sideways = ['w4:p1', 'w1:p1', 'wC:p1'];
const task = (id, parent, code, x = {}) => ({ id, name: '任务' + id, parent, client: 'claude', account: 'x', createdAt: 1, unread: 0,
  status: { code, label: code, since: 1 }, ...x });
function fill(c, tasks) {
  Object.assign(c.work.state, { loaded: true, tasks, info: { state: 'up', alerts: [] } });
  c.work.state.byParent = new Map();
  for (const t of tasks) c.work.state.byParent.set(t.parent, [...(c.work.state.byParent.get(t.parent) ?? []), t]);
}

test('窗口按 Herdr 侧栏排，筛选、搜索、状态变化都不打乱', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: 1, items: [...windows].reverse() });
  fill(c, []);
  assert.deepEqual(listed(c), sideways);
  c.state.map.roleFilter = 'standalone';
  assert.deepEqual(listed(c), ['w1:p1', 'wC:p1']);
  c.state.map.roleFilter = 'all';
  c.state.map.search = '窗';
  assert.deepEqual(listed(c), sideways);
  c.state.map.search = '';
  c.normalizeMapPayload({ at: 2, items: windows.map((x) => ({ ...x, status: x.order ? '运行中' : '空闲' })) });
  assert.deepEqual(listed(c), sideways);
});

test('读不到顺序时按名字排', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: 1, items: windows.map(({ order, ...x }) => x) });
  fill(c, []);
  assert.deepEqual(listed(c), [...sideways].reverse());
});

test('已合并的任务算结束，详情里能点到并进的那个', () => {
  const { c, elements } = view();
  c.normalizeMapPayload({ at: 1, items: windows });
  const into = task('22222222-aaaa', 'a', 'running');
  const merged = task('11111111-aaaa', 'gone', 'merged', { unread: 1, status: { code: 'merged', label: '已合并', since: Date.now(), mergedInto: into.id } });
  fill(c, [into, merged]);
  assert.doesNotMatch(tree(c), /窗口关了|任务11111111/);
  assert.deepEqual(Array.from(c.accountEntries(), (e) => e.count), [1]);
  c.work.state.selected = merged.id;
  c.work.renderDetail();
  assert.match(elements.taskHead.innerHTML, /并进了[\s\S]*data-task="22222222-aaaa"[^>]*>任务22222222-aaaa/);
  fill(c, [merged]);
  c.work.renderDetail();
  assert.match(elements.taskHead.innerHTML, /并进了：任务 22222222/);
});

test('同项目多窗口分组、跨窗等待依赖、协作徽章与右侧协作视图', () => {
  const elements = {};
  const element = () => {
    const listeners = {};
    return {
      listeners, innerHTML: '', style: {}, scrollTop: 0,
      addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      classList: { add() {}, remove() {}, toggle() {} },
    };
  };
  const document = { addEventListener() {}, querySelector: () => null, getElementById: (id) => elements[id] ??= element() };
  const apiPosts = [];
  const c = { console, document, URLSearchParams, setTimeout, window: { addEventListener() {}, matchMedia: () => ({ matches: true }) } };
  const host = fakeHost({
    view: (id) => document.getElementById('view-' + id),
    apiPost: async (p, b) => { apiPosts.push([p, b]); return {}; },
  });
  runInNewContext(read('window-detail.js'), c);
  runInNewContext(read('work.js'), c);
  runInNewContext(read('workbench.js').replace('  return plugin;',
    '  renderSidebar = updateMapPill = function () {};\n' +
    '  Object.assign(globalThis, { state, work, detail, normalizeMapPayload, renderMapTree, computeMapVisible, computeCrossWindowWaits, renderMapAll, renderPane });\n  return plugin;'), c);
  c.window.HerdrPages.workbench(host).init();

  const EVIL = '<img src=x onerror=alert(1)>';
  const multi = [
    { id: 'w1:p1', role: 'main', workspace: 'proj-a', name: '主窗一', status: '空闲', session: 'sa', order: 0 },
    { id: 'w1:p2', role: 'main', workspace: 'proj-a', name: '主窗二', status: '运行中', session: 'sb', order: 1 },
    { id: 'w2:p1', role: 'standalone', workspace: 'solo-proj', name: '单窗', status: '空闲', session: 'sc', order: 2 },
    { id: 'w3:p1', role: 'standalone', workspace: 'proj-b' + EVIL, name: '乙1', status: '空闲', session: 'sd', order: 3 },
    { id: 'w3:p2', role: 'standalone', workspace: 'proj-b' + EVIL, name: '乙2', status: '空闲', session: 'se', order: 4 },
  ];
  const collab = {
    tells: [
      { at: 2000, id: 't1', from: { paneId: 'w1:p1', sessionId: 'sa' }, fromName: '主窗一', fromWorkspace: 'proj-a',
        to: { paneId: 'w1:p2', sessionId: 'sb' }, toName: '主窗二', toWorkspace: 'proj-a', summary: '接口已合' + EVIL, urgent: false, state: 'sent' },
    ],
    pending: [
      { at: 3000, id: 'p1', from: { paneId: 'w1:p2', sessionId: 'sb' }, fromName: '主窗二', fromWorkspace: 'proj-a',
        to: { paneId: 'w1:p1', sessionId: 'sa' }, toName: '主窗一', toWorkspace: 'proj-a', summary: '停一下', urgent: true, state: 'queued', why: '有草稿' },
    ],
  };
  c.normalizeMapPayload({ at: Date.now(), items: multi }, false, collab);
  fill(c, [
    task('t-run', 'sa', 'running', { name: '跑模拟器', devices: ['LD3'] }),
    task('t-wait-cross', 'sb', 'queued', { name: '测登录', devices: ['ld3'], status: { code: 'queued', label: '排队', waitingFor: '跑模拟器', since: 2 } }),
    // 同父窗口等待不算跨窗等待
    task('t-wait-same', 'sa', 'queued', { name: '同窗排队', devices: ['LD3'], status: { code: 'queued', label: '排队', waitingFor: '跑模拟器', since: 3 } }),
  ]);

  const waits = c.computeCrossWindowWaits();
  assert.equal(waits.length, 1);
  assert.equal(waits[0].waitingTask.id, 't-wait-cross');
  assert.equal(waits[0].blockingTask.id, 't-run');
  assert.deepEqual(waits[0].devices, ['ld3']);

  const html = tree(c);
  // 保持侧栏顺序：w1:p1, w1:p2, w2:p1, w3:p1, w3:p2
  assert.deepEqual(listed(c), ['w1:p1', 'w1:p2', 'w2:p1', 'w3:p1', 'w3:p2']);
  // proj-a 和 proj-b 有分组头，solo-proj 只有 1 个窗口不包分组头
  assert.match(html, /data-project-group="proj-a"[\s\S]*2 个窗口[\s\S]*1 处跨窗等待[\s\S]*互发 2/);
  assert.doesNotMatch(html, /data-project-group="solo-proj"/);
  // proj-b 无等待无互发，不显示多余徽章，且工作区名 XSS 转义
  assert.match(html, /data-project-group="proj-b&lt;img/);
  const projBHead = html.match(/<button[^>]*data-project-group="proj-b[^"]*"[^>]*>[\s\S]*?<\/button>/)[0];
  assert.doesNotMatch(projBHead, /collab-badge|<img/);

  // 点击分组头打开右侧同项目协作视图
  const click = (attrs) => {
    const el = { getAttribute: (k) => attrs[k] ?? null };
    const event = { stopPropagation() {}, target: { closest: (sel) => (sel.startsWith('[') && sel.endsWith(']') && sel.slice(1, -1) in attrs ? el : null) } };
    for (const fn of elements['view-map'].listeners.click || []) fn(event);
  };
  click({ 'data-project-group': 'proj-a' });
  assert.equal(c.state.map.selectedProject, 'proj-a');
  assert.match(elements.mapInspector.innerHTML, /同项目协作 · 2 个窗口/);
  assert.match(elements.mapInspector.innerHTML, /谁在等谁[\s\S]*测登录[\s\S]*在等[\s\S]*跑模拟器/);
  assert.match(elements.mapInspector.innerHTML, /最近窗口互发[\s\S]*停一下[\s\S]*接口已合/);
  assert.doesNotMatch(elements.mapInspector.innerHTML, /<img/);

  // 点击主窗切换回主窗详情，且绝不调用 /api/window-talk
  click({ 'data-window': 'w1:p1' });
  assert.equal(c.state.map.selectedProject, null);
  assert.equal(c.state.map.selectedId, 'w1:p1');
  assert.match(elements.mapInspector.innerHTML, /它派出去的活[\s\S]*窗口协作动态/);
  assert.deepEqual(apiPosts, []);
});
