import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readUi } from './pages.mjs';
import { SKIP_PLAIN } from '../../src/selection.mjs';

const EVIL = '<img src=x onerror=alert(1)>"\'<script>';
function view() {
  const context = { window: {}, document: { getElementById: () => ({ addEventListener() {} }) } };
  runInNewContext(readUi('dispatch.js'), context);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return context.window.createDispatchView({ esc, formatClock: String, renderAgentIcon: () => '', isActive: () => false });
}
const account = (x) => ({ id: 'a', client: 'claude', vendor: 'Claude', label: 'cc1', command: 'cc1', dispatch: 'auto', canDispatch: true, available: true, blocked: '', needsConfirm: false, quota: [{ label: '本周', left: 12.9 }], ...x });
const data = (x) => ({ error: '', accounts: [], prompts: [], recent: [], refusals: [], ...x });

test('each account says whether it can be used right now', () => {
  const now = (x) => /class="now">(.*?)<\/div>/.exec(view().html(data({ accounts: [account(x)] })))[1];
  assert.match(now({}), /可派活/);
  assert.match(now({ needsConfirm: true }), /需确认/);
  assert.match(now({ dispatch: 'named' }), /点名才用/);
  assert.match(now({ dispatch: 'named', needsConfirm: true }), /点名才用/);
  assert.match(now({ available: false, blocked: '本周额度用完' }), /无法派活：本周额度用完/);
  assert.match(now({ dispatch: 'off', available: false, blocked: '已停用' }), /派活停用/);
  assert.match(now({ available: null }), /暂无法确认/);
  assert.match(now({ dispatch: 'named', schedule: '周五 自动', mode: 'auto' }), /可派活.*周五 自动/);
  assert.match(now({ dispatch: 'auto', schedule: '白天停用', mode: 'off', available: false, blocked: 'x' }), /派活停用/);
});

test('with custom hours only that switch is on', () => {
  const on = (x) => [...view().html(data({ accounts: [account(x)] })).matchAll(/aria-pressed="true"[^>]*>([^<]+)/g)].map((m) => m[1]);
  assert.deepEqual(on({ dispatch: 'auto' }), ['自动']);
  assert.deepEqual(on({ dispatch: 'auto', schedule: '白天停用', mode: 'auto' }), ['自定义']);
});

test('rules and prompts stay readable without the scheduler, and nothing is put on the page as markup', () => {
  const html = view().html(data({ error: '调度程序没启动', accounts: [account({ vendor: EVIL, blocked: EVIL, available: false })], prompts: [{ title: EVIL, when: EVIL, path: EVIL, text: EVIL, error: '' }],
    recent: [{ id: EVIL, at: 1, name: EVIL, account: EVIL, model: EVIL, byUser: true, quote: EVIL, reason: EVIL, statusText: EVIL }], refusals: [{ client: EVIL, model: EVIL, category: EVIL, dispatched: 1, refused: 1, partial: 0 }] }));
  assert.match(html, /仍可查看[\s\S]*程序把关[\s\S]*不足 10%/);
  assert.doesNotMatch(html, /<img|<script/i);
});

test('refusals are shown against everything that was sent, per model', () => {
  const r = (x) => ({ client: 'claude', model: 'opus', category: 'dev', dispatched: 0, refused: 0, partial: 0, inWindow: 0, ...x });
  const html = view().html(data({ refusals: [r({ dispatched: 33 }), r({ category: 'reverse', dispatched: 17, refused: 1, partial: 1 }), r({ category: 'window', inWindow: 3 }), r({ client: 'codex', model: 'luna', dispatched: 3 })] }));
  assert.match(html, /共安排 <strong>53<\/strong> 次，拒绝 <strong>2<\/strong> 次（整项 1 次，部分 1 次）。另含窗口直接对话 3 次/);
  assert.match(html, /opus<\/span><span>50 次<\/span><span class="bad">2 次[\s\S]*4%[\s\S]*3 次/);
  assert.match(html, /luna<\/span><span>3 次<\/span><span class="muted">0 次[\s\S]*0%/);
});

const stat = (x) => ({ client: 'codex', model: 'sol', effort: 'medium', category: 'dev', dispatched: 0, judged: 0, pending: 0, firstPass: 0, reworked: 0, failed: 0, ability: 0, abilityInferred: 0, unclearTask: 0, external: 0, userChange: 0, unspecified: 0, inferred: 0, rate: null, smallSample: false, raiseEffort: false, ...x });
const board = (outcomes, x) => view().html(data({ outcomes, ...x })).split('模型任务未完成统计')[1];
const ok = (stats, items = []) => ({ state: 'ok', error: '', stats, items });

test('work not done: merged levels divide the counts again, and pending stays out of the share', () => {
  const html = board(ok([stat({ dispatched: 4, judged: 2, pending: 2, ability: 2, abilityInferred: 1, firstPass: 0, failed: 2, rate: 100, smallSample: true }),
    stat({ category: 'ui', dispatched: 8, judged: 8, firstPass: 8, rate: 0, unclearTask: 2 })]));
  assert.match(html, /2 次 · 20%/); // 2 / 10, not the average of 100 and 0
  assert.match(html, /12 次<small class="muted">2 次待结论/);
  assert.match(html, /含 1 次按旧记录推断/);
  assert.match(html, /建议加档：没有/);
  assert.doesNotMatch(html, /次数较少/); // merged it is 10
  assert.match(board(ok([stat({ dispatched: 2, judged: 2, rate: 0, smallSample: true })])), /<small class="muted">次数较少/);
});

test('work not done: an opened row shows the kinds and each case, escaped', () => {
  const v = view();
  const d = data({ outcomes: ok([stat({ client: EVIL, model: EVIL, effort: EVIL, category: EVIL, dispatched: 2, judged: 2, ability: 1, external: 1, rate: 50, smallSample: true, raiseEffort: true })],
    [{ at: 1, name: EVIL, client: EVIL, model: EVIL, effort: EVIL, category: EVIL, source: 'inferred', sourceLabel: EVIL, verdictLabel: EVIL, detail: EVIL, doneBy: { client: EVIL, model: EVIL, effort: EVIL } }]) });
  v.open('outcome-' + [EVIL, EVIL, EVIL].join('/'));
  const html = v.html(d);
  assert.match(html, /source guess[\s\S]*后来由[\s\S]*其他原因（不算模型的）：外部原因 1 次/);
  assert.doesNotMatch(html, /<img|<script/i);
});

test('work not done: raise-effort rows are listed on top', () => {
  const html = board(ok([stat({ dispatched: 10, judged: 10, ability: 3, rate: 30, raiseEffort: true })]));
  assert.match(html, /建议加档<\/strong>[\s\S]*开发<\/b>活：Codex 的 sol，medium 档。10 次有结论，<span class="bad">3 次能力不够（30%）[\s\S]*模型和档位/);
});

test('work not done: no data, an older scheduler and a failing one only change this part', () => {
  assert.match(board(ok([])), /暂无数据/);
  assert.match(board({ state: 'old', error: 'x', stats: [], items: [] }), /重启调度程序后生成数据/);
  assert.match(board(undefined), /重启调度程序后生成数据/);
  assert.match(board({ state: 'error', error: EVIL, stats: [], items: [] }), /读取失败：/);
  assert.doesNotMatch(board({ state: 'error', error: EVIL, stats: [], items: [] }), /<img|<script/i);
  assert.match(board({ state: 'error', error: 'x', stats: [], items: [] }, { error: '调度程序没启动' }), /暂时无法读取/);
  assert.match(view().html(data({ outcomes: { state: 'old' } })), /谁拒绝过什么[\s\S]*模型任务未完成统计/);
});

const nowCell = (x) => /class="now">(.*?)<\/div>/.exec(view().html(data({ accounts: [account(x)] })))[1];

test('the list\'s marks and words are shown as given', () => {
  assert.match(nowCell({ mode: 'auto', hint: { skip: '5 小时额度只剩 6%，同类里跳过' } }), /先跳过<\/span><small>5 小时额度只剩 6%，同类里跳过/);
  assert.doesNotMatch(nowCell({ mode: 'auto', hint: { skip: 'x' } }), /可派活/);
  assert.match(nowCell({ dispatch: 'named', mode: 'named', hint: { skip: '只剩 6%' } }), /点名才用<\/span><small>只剩 6%/);
  assert.match(nowCell({ mode: 'auto', hint: { use_first: '同类里优先', caution: '可能中途用完' } }), /可派活<\/span><small>同类里优先<\/small><small>可能中途用完/);
  assert.match(nowCell({ mode: 'auto', quotaText: '读不到：线路没通' }), /可派活<\/span><small>读不到：线路没通/);
  assert.match(nowCell({ mode: 'auto', available: false, blocked: '本周额度用完', hint: { skip: '不该显示' } }), /^<span class="bad">无法派活：本周额度用完<\/span>$/);
  assert.match(nowCell({ dispatch: 'auto', mode: 'named', notice: '怎么同意' }), /点名才用<\/span><small>怎么同意/);
  assert.match(nowCell({ mode: 'auto', quotaText: EVIL }), /<small>&#60;img/);
});

test('the rules on the page are the current ones', () => {
  const html = view().html(data({ skipOverride: SKIP_PLAIN }));
  assert.match(html, /两小时内重置仍可派/);
  assert.match(html, /摘你说过的一句话就能放行/);
  assert.match(html, /额度未知或过期时排最后，标注原因及上次读数/);
  assert.doesNotMatch(html, /5 小时不到|undefined/);
});

test('the top bar counts the accounts the list would pick by itself', async () => {
  const seen = [];
  const element = { addEventListener() {}, innerHTML: '' };
  const context = { window: {}, document: { getElementById: () => element } };
  runInNewContext(readUi('dispatch.js'), context);
  const d = data({ accounts: [account({ id: 'a', autoPick: true }), account({ id: 'b', hint: { skip: 'x' } }), account({ id: 'c' })], outcomes: { state: 'old' } });
  const page = context.window.createDispatchView({ esc: String, formatClock: String, renderAgentIcon: () => '', isActive: () => true,
    topbar: { set: (spec) => seen.push(spec.pill.text) }, apiGet: async () => d });
  await page.load();
  assert.equal(seen.at(-1), '1 个账号可自动派活');
});

test('difficulty rules and model grades are laid out as the interface gives them', () => {
  const rules = { levels: [{ name: '普通', what: EVIL, allowed: ['日常档型号，medium 以上'] }], notes: ['放宽一条'], refused: '会退回', override: '点名原话' };
  const html = view().html(data({ skipOverride: '低额度的怎么放行', difficulty: rules, accounts: [account({ models: [{ model: 'opus', efforts: [], grade: '攻坚' }, { model: 'bare', efforts: [] }] })] }));
  assert.match(html, /难度、AI、模型、档位、理由缺一退回/);
  assert.match(html, /难度和型号<\/strong>[\s\S]*普通[\s\S]*能用日常档型号，medium 以上。其余退回[\s\S]*放宽一条[\s\S]*退回提示：会退回。[\s\S]*点名原话/);
  assert.match(html, /<li>低额度的怎么放行<\/li>/);
  assert.doesNotMatch(html, /给 AI 的原话|allow_skip/);
  assert.match(html, /<div class="muted">opus·攻坚<\/div>/);
  assert.doesNotMatch(html, /bare|<img|<script/i);
  assert.doesNotMatch(view().html(data({})), /dispatch-difficulty|undefined/);
});

test('work not done: rounds are a column of their own, and each task lists its rounds in order', () => {
  const v = view();
  const item = (x) => ({ at: 1, name: '任务甲', client: 'codex', model: 'sol', effort: 'medium', category: 'dev', difficulty: 'hard', source: 'confirmed', sourceLabel: '主窗确认', verdictLabel: '返工后做成', cause: 'ability', causeLabel: '模型能力不够', detail: '漏了一半', doneBy: null, ...x });
  const rounds = [{ at: 11, cause: 'unclear_task', causeLabel: '任务没写清', detail: EVIL, retry: false }, { at: 22, cause: 'ability', causeLabel: '模型能力不够', detail: '漏了一半', retry: false }, { at: 33, cause: 'unspecified', causeLabel: '未说明', detail: '', retry: true }];
  const d = data({ outcomes: ok([stat({ dispatched: 1, judged: 1, reworked: 1, rounds: 3, ability: 1, rate: 100 })], [item({ reworks: rounds })]) });
  assert.match(board(d.outcomes), /没做成<\/span><span>返工轮数<\/span><span>能力不够/);
  assert.match(board(d.outcomes), /1 次<\/span>[\s\S]*data-label="返工轮数"><span class="">3 轮/);
  assert.match(board(d.outcomes), /返工 3 轮<\/span><\/div>/); // the maker's line
  v.open('outcome-codex/sol/medium');
  const html = v.html(d);
  assert.match(html, /开发<\/b> 派 1 次[^<]*(<[^>]+>[^<]*)*?返工 3 轮/);
  assert.match(html, /返工后做成 · 模型能力不够[\s\S]*返工 3 轮<\/span><ol class="outcome-rounds"><li><span class="muted">11 · 任务没写清<\/span>[\s\S]*22 · 模型能力不够<\/span>漏了一半<\/li>[\s\S]*33 · 未说明 · 换人重派<\/span>没写说明<\/li><\/ol>/);
  assert.equal(html.split('漏了一半').length, 2); // said once, not again above the rounds
  assert.doesNotMatch(html, /<img|<script|没有因为能力不够|没列出/);
});

test('work not done: the table can be split by difficulty, together is the default', () => {
  const v = view();
  const rows = [['hard', 1], [null, 4], ['easy', 2], ['normal', 3]].map(([difficulty, n]) => stat({ difficulty, dispatched: n, judged: n, firstPass: n, rounds: 0, raiseEffort: false }));
  const o = { ...ok([stat({ dispatched: 10, judged: 10, ability: 3, rate: 30, rounds: 0, raiseEffort: true })]), byDifficulty: rows };
  const part = () => v.html(data({ outcomes: o })).split('模型任务未完成统计')[1];
  assert.match(part(), /data-outcome-view="all" aria-pressed="true">合计<\/button><button[^>]*data-outcome-view="difficulty" aria-pressed="false">按难度/);
  assert.doesNotMatch(part(), /难度：|2026-12-25/);
  assert.match(part(), /10 次/);
  v.open('outcome-by-difficulty');
  assert.deepEqual([...part().matchAll(/class="difficulty">难度：([^<]+)<\/span><\/span><span data-label="派了">(\d+)/g)].map((m) => m[1] + m[2]), ['难1', '普通3', '简单2', '没填4']);
  assert.match(part(), /2026-12-25 起必填难度[^<]*没填/);
  assert.match(part(), /建议加档<\/strong>/); // the box keeps counting all difficulties together
  assert.doesNotMatch(part(), /class="warn">建议加档/); // and no split row claims it
  v.open('outcome-codex/sol/medium/hard');
  assert.match(part(), /开发<\/b> 派 1 次/);
});

test('work not done: the two buttons switch the view back and forth', async () => {
  const listeners = {};
  const element = { addEventListener(type, f) { listeners[type] ??= f; }, innerHTML: '' };
  const context = { window: {}, document: { getElementById: () => element } };
  runInNewContext(readUi('dispatch.js'), context);
  const o = { ...ok([stat({ dispatched: 1 })]), byDifficulty: [stat({ dispatched: 1, difficulty: 'hard' })] };
  const page = context.window.createDispatchView({ esc: String, formatClock: String, renderAgentIcon: () => '', isActive: () => false, apiGet: async () => data({ outcomes: o }) });
  await page.load();
  const click = (value) => listeners.click({ target: { closest: (s) => (s === '[data-outcome-view]' ? { getAttribute: () => value } : null) } });
  click('difficulty');
  assert.match(element.innerHTML, /难度：难/);
  click('difficulty');
  assert.match(element.innerHTML, /难度：难/);
  click('all');
  assert.doesNotMatch(element.innerHTML, /难度：难/);
});

test('the steps section defaults collapsed, keeps all rules when opened, and preserves state across refresh', async () => {
  const listeners = {};
  const element = { addEventListener(type, f) { listeners[type] ??= f; }, innerHTML: '' };
  const context = { window: {}, document: { getElementById: () => element } };
  runInNewContext(readUi('dispatch.js'), context);
  const d = data({ skipOverride: SKIP_PLAIN });
  const page = context.window.createDispatchView({ esc: String, formatClock: String, renderAgentIcon: () => '', isActive: () => false, apiGet: async () => d });
  await page.load();
  const block = () => /<details class="dispatch-steps"[^>]*>/.exec(element.innerHTML)[0];
  assert.match(block(), /data-fold="steps"/);
  assert.doesNotMatch(block(), /\sopen\b/);
  assert.match(element.innerHTML, /<summary><h2>一个活派给谁<\/h2><\/summary><p class="dispatch-note">仅作说明，不发送给 AI。<\/p>/);
  assert.equal([...element.innerHTML.match(/<div class="dispatch-flow">[\s\S]*?<\/div><\/details>/)[0].matchAll(/<li>/g)].length, 13);

  listeners.toggle({ target: { open: true, getAttribute: (k) => (k === 'data-fold' ? 'steps' : null) } });
  await page.load();
  assert.match(block(), /\sopen\b/);
  assert.equal([...element.innerHTML.match(/<div class="dispatch-flow">[\s\S]*?<\/div><\/details>/)[0].matchAll(/<li>/g)].length, 13);

  listeners.toggle({ target: { open: false, getAttribute: (k) => (k === 'data-fold' ? 'steps' : null) } });
  await page.load();
  assert.doesNotMatch(block(), /\sopen\b/);
});

test('work not done: an older scheduler without rounds or difficulty shows the old table', () => {
  const v = view();
  v.open('outcome-by-difficulty');
  v.open('outcome-codex/sol/medium');
  const old = { at: 1, name: '旧', client: 'codex', model: 'sol', effort: 'medium', category: 'dev', source: 'auto', sourceLabel: '系统自动', verdictLabel: '返工后做成', cause: 'ability', causeLabel: '模型能力不够', detail: '', doneBy: null };
  const html = v.html(data({ outcomes: { ...ok([stat({ dispatched: 1, judged: 1, ability: 1 })], [old]), byDifficulty: [stat({ dispatched: 1 })] } }));
  assert.match(html, /没写哪里不行/);
  assert.doesNotMatch(html, /返工 \d|返工轮数|data-outcome-view|难度：|12 月 25 日|undefined|NaN/);
});
