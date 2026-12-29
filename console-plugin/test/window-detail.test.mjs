import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readUi } from './pages.mjs';

const context = { window: {} };
runInNewContext(readUi('window-detail.js'), context);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const prose = (s) => context.window.toProse(s, esc);
const EVIL = '<img src=x onerror=alert(1)>';

test('the markdown AIs write becomes readable, and nothing else becomes markup', () => {
  assert.equal(prose('**好了**，见 [说明](C:/a.md) 的 `x`\n\n- 一\n- 二\n\n1. 甲\n2. 乙'), '<p><strong>好了</strong>，见 说明 的 <code>x</code></p><ul><li>一</li><li>二</li></ul><ol><li>甲</li><li>乙</li></ol>');
  assert.equal(prose('| a | b |\n|---|---|\n| 1 | 2 |'), '<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>');
  assert.equal(prose('## 标题\n```js\na < b\n```\n====== el psy congroo ======'), '<h3>标题</h3><pre>a &#60; b</pre>');
  for (const s of [EVIL, '- ' + EVIL, '| ' + EVIL + ' |', '```\n' + EVIL + '\n```', '[' + EVIL + '](x)', '**' + EVIL + '**', '# ' + EVIL]) assert.doesNotMatch(prose(s), /<img/);
});

test('main window detail removes chat blocks, lists all active tasks directly, caps ended at 10 with expand, and renders collab only when present', () => {
  const activeJobs = [...Array(8)].map((_, i) => ({ id: 'a' + i, name: '在跑' + i, ended: false, html: '<span>active' + i + '</span>' }));
  const endedJobs = [...Array(13)].map((_, i) => ({ id: 'e' + i, name: '结束' + i + EVIL, ended: true, html: '<span>ended' + i + '</span>' }));
  let collabData = { waits: [], tells: [] };
  const view = context.window.createWindowDetail({
    esc, formatClock: (t) => 'T' + t, paint: (box, h) => { box.innerHTML = h; }, badge: esc,
    asksYou: (x) => Boolean(x.ask),
    kids: () => [{ id: 'w1:p9', name: '子窗' + EVIL, status: '运行中' }],
    about: () => '主窗 · cc1 · demo',
    jobs: () => activeJobs.concat(endedJobs),
    windowCollab: () => collabData,
    resolveWindow: (seat) => (seat?.paneId === 'w1:p2' ? { id: 'w1:p2', name: '乙窗' + EVIL } : null),
  });

  const box = { innerHTML: '' };
  view.render(box, { id: 'w1:p1', name: '甲窗' + EVIL, status: '空闲', ask: 1, session: 's1' });
  const initial = box.innerHTML;
  // 去掉长对话块，保留头部状态与跳转按钮
  assert.doesNotMatch(initial, /你说的|它的回复|它正在做|再往前几轮|正在读取对话|<img/);
  assert.match(initial, /等你回话/);
  assert.match(initial, /data-focus-pane="w1:p1"[^>]*>跳到窗口/);
  // 8 个在跑全部列出 + 10 个已结束 = 18 个 data-task，且有展开其余 3 个已结束按钮
  assert.match(initial, /派发任务（22）/);
  assert.equal(initial.match(/data-task=/g).length, 18);
  assert.match(initial, /data-detail-more-ended="w1:p1"[^>]*>展开其余 3 个已结束/);
  // 没有协作动态时不展示「窗口协作动态」区块
  assert.doesNotMatch(initial, /窗口协作动态/);

  // 展开已结束任务后全部 21 个任务都列出
  view.toggleEnded('w1:p1');
  const expanded = view.html({ id: 'w1:p1', name: '甲窗', status: '空闲', session: 's1' });
  assert.equal(expanded.match(/data-task=/g).length, 21);
  assert.doesNotMatch(expanded, /展开其余/);

  // 有协作动态时展示「窗口协作动态」，默认最多 5 条并支持展开，且严格转义 XSS
  collabData = {
    waits: [{
      waitingWindow: { id: 'w1:p1', name: '甲窗' }, waitingWindowName: '甲窗',
      waitingTask: { id: 't1', name: '等设备' + EVIL },
      blockingWindow: { id: 'w1:p2', name: '乙窗' + EVIL }, blockingWindowName: '乙窗',
      blockingTask: { id: 't2', name: '占设备' },
      devices: ['LD3', EVIL],
    }],
    tells: [...Array(6)].map((_, i) => ({
      at: 100 + i, id: 'm' + i, from: { paneId: 'w1:p1' }, fromName: '甲窗',
      to: { paneId: 'w1:p2' }, toName: '乙窗', summary: '消息' + i + EVIL,
      urgent: i === 0, state: i === 0 ? 'queued' : 'sent', why: i === 0 ? '草稿' + EVIL : null,
    })),
  };
  const withCollab = view.html({ id: 'w1:p1', name: '甲窗', status: '空闲', session: 's1' });
  assert.match(withCollab, /窗口协作动态/);
  assert.equal(withCollab.match(/class="collab-item /g).length, 5);
  assert.match(withCollab, /data-detail-more-collab="w1:p1"[^>]*>展开其余 2 条动态/);
  assert.match(withCollab, /紧急/);
  assert.match(withCollab, /待投递/);
  assert.doesNotMatch(withCollab, /<img/);
});

test('projectHtml renders project windows, waits, recent tells, empty hints, and escapes XSS', () => {
  let projData = { waits: [], tells: [] };
  const view = context.window.createWindowDetail({
    esc, formatClock: (t) => 'C' + t, paint: () => {}, badge: esc,
    asksYou: () => false, kids: () => [], jobs: () => [],
    about: (w) => w.client || 'claude',
    projectCollab: () => projData,
    resolveWindow: (seat) => (seat?.paneId === 'w1:p1' ? { id: 'w1:p1', name: '甲窗' } : null),
  });
  const wsWindows = [
    { id: 'w1:p1', name: '甲窗' + EVIL, status: '运行中', client: 'claude' },
    { id: 'w1:p2', name: '乙窗', status: '空闲', client: 'codex' },
  ];
  const empty = view.projectHtml('proj' + EVIL, wsWindows);
  assert.match(empty, /同项目协作 · 2 个窗口/);
  assert.match(empty, /暂无跨窗等待/);
  assert.match(empty, /暂无互发记录/);
  assert.doesNotMatch(empty, /<img/);

  projData = {
    waits: [{
      waitingWindow: wsWindows[1], waitingWindowName: '乙窗',
      waitingTask: { id: 'q1', name: '测功能' + EVIL },
      blockingWindow: wsWindows[0], blockingWindowName: '甲窗',
      blockingTask: { id: 'b1', name: '跑编译' },
      devices: ['LD1'],
    }],
    tells: [{
      at: 900, id: 'm1', from: { paneId: 'w1:p1' }, fromName: '甲窗',
      to: { paneId: 'w1:p9' }, toName: '已关窗' + EVIL,
      summary: '合完了' + EVIL, urgent: true, state: 'queued', why: '有草稿' + EVIL,
    }],
  };
  const full = view.projectHtml('proj', wsWindows);
  assert.match(full, /谁在等谁[\s\S]*data-task="q1"[\s\S]*在等[\s\S]*data-task="b1"[\s\S]*LD1/);
  assert.match(full, /最近窗口互发[\s\S]*data-window="w1:p1"[\s\S]*→[\s\S]*已关窗[\s\S]*紧急[\s\S]*待投递[\s\S]*C900/);
  assert.doesNotMatch(full, /<img/);
});

test('shortModelName and renderMetaChips shorten claude prefix, preserve title, hide workspace in project list, and escape XSS', () => {
  assert.equal(context.window.shortModelName('claude-opus-5-6'), 'opus-5-6');
  assert.equal(context.window.shortModelName('claude-haiku-5-5'), 'haiku-5-5');
  assert.equal(context.window.shortModelName('gpt-6.3-astra'), 'gpt-6.3-astra');
  assert.equal(context.window.shortModelName('gemini-4-neon'), 'gemini-4-neon');
  assert.equal(context.window.shortModelName('claude-'), 'claude-');

  const chips = context.window.renderMetaChips({
    account: 'cc-b', model: 'claude-opus-5-6', effort: 'xhigh', workspace: 'proj-x', note: EVIL,
  }, { esc });
  assert.match(chips, /class="meta-chip model" title="claude-opus-5-6">opus-5-6<\/span>/);
  assert.match(chips, /class="meta-chip effort" title="思考强度：xhigh">xhigh<\/span>/);
  assert.match(chips, /class="meta-chip project" title="项目：proj-x">proj-x<\/span>/);
  assert.doesNotMatch(chips, /<img/);

  const detail = context.window.createWindowDetail({
    esc, formatClock: String, paint: () => {}, badge: esc, asksYou: () => false, kids: () => [], jobs: () => [],
    meta: (w) => ({ account: w.account, model: w.model, effort: w.effort, workspace: w.workspace }),
  });
  const wsHtml = detail.projectHtml('proj-x', [
    { id: 'w1:p1', name: '甲窗', status: '运行中', account: 'cc-a', model: 'claude-opus-5-6', effort: 'high', workspace: 'proj-x' },
  ]);
  assert.match(wsHtml, /<span class="collab-win-head">甲窗<span class="meta-chip account" title="账号：cc-a">cc-a<\/span><\/span>/);
  assert.match(wsHtml, /<span class="collab-win-meta">[\s\S]*?<span class="meta-chip model" title="claude-opus-5-6">opus-5-6<\/span>/);
  assert.doesNotMatch(wsHtml, /class="meta-chip project"/);

  const winHtml = detail.html({ id: 'w1:p1', name: '甲窗', status: '运行中', account: 'cc-a', model: 'claude-opus-5-6', effort: 'high', workspace: 'proj-x' });
  assert.match(winHtml, /<h2>甲窗<span class="meta-chip account" title="账号：cc-a">cc-a<\/span><\/h2>/);
  assert.match(winHtml, /<div class="talk-meta-row">[\s\S]*?<span class="meta-chip model" title="claude-opus-5-6">opus-5-6<\/span><span class="meta-chip effort" title="思考强度：high">high<\/span><span class="meta-chip project" title="项目：proj-x">proj-x<\/span>/);
});
