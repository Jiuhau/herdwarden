// 派活看板：一类活一个标签，标签里是一张流程图，写清先给谁、谁不行了给谁、哪几个并行。
// 能不能派、为什么跳过、现在会派给谁，全部来自接口（管家 src/dispatch-board.mjs 和 src/selection.mjs），这里不另外判断。
// 步骤怎么改在 board-steps.js（纯算），怎么拖在 board-drag.js，这里管画和存。
'use strict';

window.createBoardView = function ({ esc, showToast, apiGet, apiPost, scroller, dialog }) {
  const S = window.BoardSteps;
  const GLOBAL = '__global__';
  const UNTIL = [['today', '今天'], ['days3', '三天'], ['forever', '一直']];
  const MINUTE = 60000, HOUR = 60 * MINUTE;
  // 各家 AI 一个颜色：按名单里出现的次序取，新接的 AI 自动就有色，代码里不写死是哪一家
  const PALETTE = ['#fdba74', '#5eead4', '#93c5fd', '#d8b4fe', '#6ee7b7', '#fca5a5', '#fcd34d', '#a5b4fc'];
  const STALE = 30 * MINUTE; // 超过这么久没读到额度才显眼提醒
  const HOLD = 500; // 拖着在标签上停这么久就切过去
  const DOCK = 860; // 内容区比这窄，「可用的 AI」就吸到底部

  const state = {
    data: null, doc: null, rev: '', error: '', saving: false, dragging: false, sliding: false, held: null,
    who: GLOBAL, tab: '', level: 'normal', panel: null, undo: null, focus: '', openLive: false
  };
  let turn = 0; // 读数的先后：存过以后，存之前发出去的那次读回来就不要了

  // ---- 小工具 ----
  function spanText(ms) {
    if (ms < HOUR - 30000) return Math.max(1, Math.round(ms / MINUTE)) + ' 分钟';
    if (ms < 47.5 * HOUR) return Math.round(ms / HOUR) + ' 小时';
    return Math.round(ms / 24 / HOUR) + ' 天';
  }
  function agoText(at) { const d = Date.now() - at; return d < MINUTE ? '刚才' : spanText(d) + '前'; }
  function copy(x) { return JSON.parse(JSON.stringify(x)); }

  // ---- 取数 ----
  function lanes() { return state.doc.lanes; }
  function laneOf(id) { return lanes().find(function (l) { return l.id === id; }) || null; }
  function tab() { return laneOf(state.tab) ? state.tab : lanes()[0].id; }
  function labelOf(id) { const l = laneOf(id); return l ? l.name : id; }
  // 现在改的是全局还是某个主窗
  function scope() { return state.who === GLOBAL ? state.doc.global : state.doc.windows[state.who] || null; }
  function editable() { return state.who === GLOBAL || Boolean(scope()); }
  /**
   * 这一类现在实际照哪一份走。from：own 这一层自己排的、global 跟全局、default 还没排过。
   * 写明是空的（谁都不派）和还没排过不是一回事，前者 emptied。
   */
  function view(id) {
    const own = scope(), mine = own && own.lanes && own.lanes[id], g = state.who !== GLOBAL && state.doc.global.lanes && state.doc.global.lanes[id];
    if (mine && mine.steps) return { steps: mine.steps, from: 'own', emptied: !mine.steps.length };
    if (g && g.steps) return { steps: g.steps, from: 'global', emptied: !g.steps.length };
    const d = state.data.defaults || {};
    return { steps: d[id] || d.other || [], from: 'default', emptied: false };
  }
  function poolOf(account) { return (state.data.pool || []).find(function (p) { return p.account === account; }); }
  function nameOf(account) {
    const p = poolOf(account);
    if (!p) return account;
    if (!p.label || p.label === p.vendor) return p.vendor;
    // 名字本身已经带了客户端名就不再加前缀，免得「Antigravity Antigravity 2 号」
    const vendor = String(p.vendor || '');
    return vendor && p.label.toLowerCase().indexOf(vendor.toLowerCase()) === 0 ? p.label : (vendor ? vendor + ' ' : '') + p.label;
  }
  function adviceOf(id) { const a = state.data.advice && state.data.advice[id]; return (a && a[state.level]) || null; }
  function liveOf(id) { return (state.data.live && state.data.live[id]) || { running: [], queued: [] }; }

  // ---- 存 ----
  async function save(message) {
    state.saving = true;
    turn++;
    render();
    try {
      const done = await apiPost('/api/board/save', { rev: state.rev, board: { lanes: state.doc.lanes, global: state.doc.global, windows: state.doc.windows } });
      state.rev = done.rev;
      if (message) showToast(message);
    } catch (err) {
      state.undo = null;
      state.doc = null; // 没存上，照文件里的重画
      showToast((err && err.message) || '保存失败');
    }
    state.saving = false;
    await load({ keepPanel: true });
  }
  // 改之前先留一份，用来撤销上一步
  function change(message, fn) {
    if (!state.doc || state.saving) return;
    const before = { doc: copy(state.doc), tab: tab() };
    fn();
    state.undo = before;
    return save(message);
  }
  function undo() {
    if (!state.undo || state.saving) return;
    state.doc = state.undo.doc;
    state.tab = state.undo.tab;
    state.undo = null;
    state.panel = null;
    return save('已撤销');
  }

  // ---- 改内容 ----
  /** 只写这一类。别的标签没排过就还是没排过，一个字都不动。 */
  function write(id, steps) {
    const layer = scope();
    if (!layer.lanes) layer.lanes = {};
    layer.lanes[id] = { steps: steps };
  }
  /**
   * 把一个 AI 从 from 那张图（没有就是从可用区）放到 lane 那张图的 to 处；lane 是 null 表示从 from 里拿掉。
   * 从一类拖到另一类是挪过去，设过的条件跟着走；那边本来就有它，就用那边的条件，只换位置。
   */
  function put(account, from, lane, to) {
    const ai = (from && S.aiOf(view(from).steps, account)) || S.newAi(account);
    if (from && from !== lane) write(from, S.place(view(from).steps, ai, null));
    if (lane) write(lane, S.place(view(lane).steps, ai, to));
  }
  function drop(account, from, lane, to) {
    const name = nameOf(account);
    const words = !lane ? '已从「' + labelOf(from) + '」移除 ' + name : from === lane || S.stepOf(view(lane).steps, account) >= 0 ? '已调整顺序' : '已将 ' + name + ' 添加至「' + labelOf(lane) + '」';
    return change(words, function () {
      put(account, from, lane, to);
      if (state.panel === account) state.panel = null;
    });
  }
  function addToEnd(account) {
    const id = tab(), steps = view(id).steps;
    if (S.stepOf(steps, account) >= 0) { state.panel = account; state.focus = 'node-' + account; return render(); }
    state.focus = 'node-' + account;
    return drop(account, null, id, { at: steps.length });
  }
  function act(account, what) {
    const id = tab(), next = S.act(view(id).steps, account, what);
    if (!next) return;
    if (what === 'out') { state.panel = null; state.focus = 'pool-' + account; }
    return change(what === 'out' ? '已从「' + labelOf(id) + '」移除 ' + nameOf(account) : '已调整顺序', function () { write(id, next); });
  }
  function setAi(account, field, value, message) {
    const id = tab(), steps = copy(view(id).steps), ai = S.aiOf(steps, account);
    if (!ai) return;
    ai[field] = value;
    return change(message, function () { write(id, steps); });
  }
  function toggleLevel(account, level) {
    const ai = S.aiOf(view(tab()).steps, account);
    if (!ai) return;
    const next = S.LEVELS.map(function (l) { return l[0]; }).filter(function (l) { return ai.levels.includes(l) !== (l === level); });
    if (!next.length) return showToast('至少要接一种难度');
    return setAi(account, 'levels', next, '已改');
  }
  function restoreDefault() {
    const id = tab();
    return change('「' + labelOf(id) + '」' + (state.who === GLOBAL ? '已恢复默认' : '已跟随全局'), function () { delete scope().lanes[id]; state.panel = null; });
  }
  function setOwn(on) {
    if (Boolean(scope()) === on) return;
    return change(on ? '已开启单独设置' : '已跟随全局', function () {
      const row = (state.data.windowList || []).find(function (w) { return w.id === state.who; });
      if (on) state.doc.windows[state.who] = { name: (row && row.name) || state.who, until: untilFor('today'), lanes: {}, relay: null };
      else delete state.doc.windows[state.who];
      state.panel = null;
    });
  }
  // 「今天」按北京时间当天结束算
  function untilFor(choice) {
    if (choice === 'forever') return null;
    const shift = 8 * HOUR, end = Math.floor((Date.now() + shift) / 86400000) * 86400000 + 86400000 - shift;
    return new Date(end + (choice === 'days3' ? 2 * 86400000 : 0)).toISOString();
  }
  function untilKind(iso) {
    if (!iso) return 'forever';
    return Date.parse(iso) - Date.now() > 36 * HOUR ? 'days3' : 'today';
  }
  function relayNow() {
    const layers = [scope(), state.doc.global].map(function (x) { return (x && x.relay) || {}; });
    return Object.assign({ on: true, startBelow: 5, backgroundBelow: 5, waitMinutes: 30 }, layers[1], layers[0]);
  }
  function setRelay(key, value, message) {
    return change(message, function () { scope().relay = Object.assign({}, scope().relay, { [key]: value }); });
  }

  // ---- 标签：新建、改、删 ----
  function saveLane(id, name, note) {
    const bad = S.badLane(lanes(), name, note, id);
    if (bad) throw new Error(bad);
    if (id) return change('已改', function () { state.doc.lanes = S.editLane(lanes(), id, name, note); });
    let made;
    do made = 'c-' + Math.random().toString(16).slice(2, 8).padEnd(6, '0'); while (laneOf(made));
    // 新标签不写步骤：先跟默认分工，用户一拖才变成他自己排的
    return change('已创建「' + String(name).trim() + '」', function () { state.doc.lanes = S.addLane(lanes(), made, name, note); state.tab = made; state.panel = null; });
  }
  function removeLane(id) {
    if (id === 'other') return;
    return change('已删除「' + labelOf(id) + '」，归入「' + labelOf('other') + '」', function () {
      state.tab = '';
      state.panel = null;
      state.doc.lanes = lanes().filter(function (l) { return l.id !== id; });
      [state.doc.global].concat(Object.values(state.doc.windows)).forEach(function (x) { if (x.lanes) delete x.lanes[id]; });
    });
  }
  function askLane(id) {
    const old = id ? laneOf(id) : { name: '', note: '' }, fixed = id === 'other';
    dialog(id ? '编辑「' + old.name + '」' : '新建类别',
      '<div class="form-field"><label class="form-label" for="laneName">名称</label><input class="form-control" id="laneName" maxlength="' + S.NAME_MAX + '" autocomplete="off" value="' + esc(old.name) + '"' + (fixed ? ' disabled' : ' placeholder="例：写文档"') + '></div>' +
      '<div class="form-field"><label class="form-label" for="laneNote">类别说明（供 AI 识别）</label><input class="form-control" id="laneNote" maxlength="' + S.NOTE_MAX + '" autocomplete="off" value="' + esc(old.note) + '" placeholder="例：写教程、整理知识库、改说明书"></div>',
      { label: id ? '保存' : '新建', run: async function (box) {
        const get = function (x) { return box.content.querySelector(x).value; };
        const done = saveLane(id, get('#laneName'), get('#laneNote'));
        box.close();
        await done;
      } });
  }

  // ---- 画 ----
  function colorOf(account) {
    const p = poolOf(account), seen = [...new Set((state.data.pool || []).map(function (x) { return x.client; }))];
    const at = p ? seen.indexOf(p.client) : seen.length;
    return PALETTE[at % PALETTE.length];
  }
  function level(left) { return left <= 10 ? ' low' : left <= 25 ? ' tight' : ''; }
  function bar(w) {
    const left = w.unlimited ? 100 : w.left;
    return '<span class="q-bar' + (left === null ? ' none' : '') + '"><i style="width:' + (left === null ? 0 : Math.max(2, Math.min(100, left))) + '%"></i></span>';
  }
  function leftText(w) { return w.unlimited ? '不限量' : w.left === null ? '读不到' : w.left + '%'; }
  function resetText(p) {
    const lines = (p.windows || []).filter(function (w) { return w.resetsAt > Date.now(); }).map(function (w) { return w.label + ' ' + spanText(w.resetsAt - Date.now()) + '后重置'; });
    return lines.concat(p.observedAt ? agoText(p.observedAt) + '读的' : []).join('\n');
  }
  /** 额度：每个周期一条，写剩多少；多久重置、什么时候读的放悬停里，读数太旧才摆出来。 */
  function quota(p, why) {
    if (!p) return '<span class="n-line muted">账号已不在名单中</span>';
    if (!(p.windows || []).length) return why ? '' : '<span class="n-line bad">' + esc(p.quotaText || '读不到额度') + '</span>'; // 跳过的原因里已经写了
    const old = p.observedAt && Date.now() - p.observedAt > STALE;
    return '<span class="n-quota">' + p.windows.map(function (w) {
      return '<span class="q-row' + (w.unlimited || w.left === null ? '' : level(w.left)) + '"><span class="q-name">' + esc(w.label) + '</span>' + bar(w) + '<span class="q-left">' + leftText(w) + '</span></span>';
    }).join('') + '</span>' + (old ? '<span class="n-line warn">' + agoText(p.observedAt) + '读的</span>' : '');
  }
  /** 最紧的那个周期。 */
  function tightest(p) {
    const known = (p.windows || []).filter(function (w) { return !w.unlimited && w.left !== null; }).sort(function (a, b) { return a.left - b.left; });
    return known[0] || (p.windows || []).find(function (w) { return w.unlimited; }) || { label: '', left: null };
  }

  /** 这张图现在走到哪：picked 是会派给谁，why 是谁为什么被跳过。名单读不到时 known 是假的，什么都不点亮。 */
  function route(id) {
    const a = adviceOf(id), v = view(id), known = Boolean(a) && !state.data.error;
    const picked = known && !v.emptied && a.list[0] ? a.list[0].account : null;
    return { known: known, picked: picked, at: picked ? S.stepOf(v.steps, picked) : -1,
      why: function (account) { const hit = known && a.skipped.find(function (s) { return s.account === account; }); return hit ? hit.why : ''; } };
  }

  function node(id, ai, way) {
    const p = poolOf(ai.account), why = way.why(ai.account), picked = way.picked === ai.account, name = nameOf(ai.account);
    const run = liveOf(id).running.filter(function (t) { return t.account === ai.account; }).length;
    const held = state.held && state.held.from === id && state.held.account === ai.account;
    const soon = !why && p && p.useFirst;
    const facts = [soon ? '<span class="good">快重置，优先使用</span>' : '', run ? '<span class="warn">运行中 ' + run + '</span>' : '', esc(S.limits(ai))].filter(Boolean).join(' · ');
    return '<button type="button" class="flow-node' + (picked ? ' picked' : why ? ' skipped' : '') + (held ? ' dragging' : '') + '" style="--c:' + colorOf(ai.account) + '" data-node="' + esc(ai.account) + '" data-k="node-' + esc(ai.account) + '"' +
      (editable() ? ' data-drag="' + esc(ai.account) + '" data-from="' + esc(id) + '"' : ' disabled') + ' aria-expanded="' + (state.panel === ai.account) + '" title="' + esc(p ? resetText(p) : '') + '">' +
      '<span class="n-top"><b>' + esc(name) + '</b>' + (picked ? '<span class="n-now">现在给它</span>' : '') + '</span>' + quota(p, why) +
      (facts ? '<span class="n-line">' + facts + '</span>' : '') + (why ? '<span class="n-line n-why" title="' + esc(why) + '">' + esc(why) + '</span>' : '') + '</button>';
  }
  function arrow(i, lit, text) {
    return '<div class="flow-arrow' + (lit ? ' lit' : '') + '" data-slot="' + i + '"><span class="flow-line"></span>' + (text ? '<small>' + esc(text) + '</small>' : '') + '</div>';
  }
  function flow(id) {
    const v = view(id), n = v.steps.length, way = route(id), stuck = way.known && !way.picked;
    const start = '<div class="flow-end lit">' + esc(labelOf(id)) + '任务进入</div>';
    if (!n) {
      return '<div class="flow empty">' + start + arrow(0, false) + '<div class="flow-empty' + (v.emptied ? ' bad' : '') + '">' +
        (v.emptied ? '此类任务将被退回，用户当次点名除外' : '无可用自动派活账号') + '<small>' + (editable() ? '拖入账号，或在「可用的 AI」中点击添加' : '') + '</small></div></div>';
    }
    return '<div class="flow">' + start + v.steps.map(function (s, i) {
      const many = s.ais.length > 1;
      return arrow(i, way.known && (stuck || i <= way.at), i ? S.nextWhen(v.steps[i - 1], state.level) : '') +
        '<div class="flow-stage' + (many ? ' many' : '') + '" data-step="' + i + '">' + (many ? '<small class="flow-many">并行，按额度分</small>' : '') +
        '<div class="flow-nodes">' + s.ais.map(function (ai) { return node(id, ai, way); }).join('') + '</div></div>';
    }).join('') + arrow(n, stuck, S.nextWhen(v.steps[n - 1], state.level)) + '<div class="flow-end' + (stuck ? ' stuck' : '') + '">均不可用时排队等待</div></div>';
  }

  function panel(id) {
    const steps = view(id).steps, account = state.panel, ai = account && S.aiOf(steps, account);
    if (!ai || !editable()) return '';
    const many = steps[S.stepOf(steps, account)].ais.length > 1, tops = [...new Set([0, 1, 2, 3, 4, 5, 6, 8, 10, ai.max || 0])].sort(function (a, b) { return a - b; });
    const button = function (what, text, tip) {
      return '<button type="button" class="btn btn-sm btn-secondary' + (what === 'out' ? ' off' : '') + '" data-act="' + what + '" data-k="act-' + what + '"' + (tip ? ' title="' + tip + '"' : '') + (S.act(steps, account, what) ? '' : ' disabled') + '>' + text + '</button>';
    };
    return '<div class="flow-panel" role="group" aria-label="' + esc(nameOf(account)) + ' 的设置"><b>' + esc(nameOf(account)) + '</b>' +
      '<label class="p-row"><span>周额度</span><input type="range" min="0" max="90" step="5" value="' + (ai.minWeekly || 0) + '" data-min data-k="min" style="--p:' + (ai.minWeekly || 0) / 0.9 + '%" aria-label="最低周额度"><output>' + minText(ai.minWeekly) + '</output></label>' +
      '<div class="p-row"><span>承接难度</span><span class="p-levels" role="group" aria-label="承接难度">' + S.LEVELS.map(function (l) {
        const on = ai.levels.includes(l[0]);
        return '<button type="button" class="level-toggle' + (on ? ' active' : '') + '" data-takes="' + l[0] + '" data-k="takes-' + l[0] + '" aria-pressed="' + on + '"><span class="level-check" aria-hidden="true"></span><span>' + l[1] + '</span></button>';
      }).join('') + '</span></div>' +
      '<label class="p-row"><span>同时最多</span><select class="board-select" data-max data-k="max">' + tops.map(function (n) { return '<option value="' + n + '"' + (n === (ai.max || 0) ? ' selected' : '') + '>' + (n ? n + ' 个' : '不限') + '</option>'; }).join('') + '</select></label>' +
      '<div class="p-acts">' + button('fore', '往前', many ? '这一步一起往前' : '') + button('back', '往后', many ? '这一步一起往后' : '') + button('join', '与上一步并行') + button('split', '单独一步') + button('out', '删除') + '</div></div>';
  }
  function minText(n) { return Number(n) ? '剩余 ≥' + n + '%' : '无最低周额度要求'; }

  function pool(id) {
    const steps = view(id).steps, can = editable();
    const rows = (state.data.pool || []).map(function (p) {
      const w = tightest(p), used = S.stepOf(steps, p.account) >= 0, name = nameOf(p.account);
      const say = !p.available ? '<span class="bad">' + esc(p.blocked || '现在不能派') + '</span>' : p.modeText && p.mode !== 'auto' ? '<span class="warn">' + esc(p.modeText) + '</span>' : p.running ? '<span class="muted">在跑 ' + p.running + '</span>' : '';
      const held = state.held && !state.held.from && state.held.account === p.account;
      return '<button type="button" class="pool-ai' + (used ? ' used' : '') + (p.available ? '' : ' off') + (held ? ' dragging' : '') + '" style="--c:' + colorOf(p.account) + '" data-pool="' + esc(p.account) + '" data-k="pool-' + esc(p.account) + '"' + (can ? ' data-drag="' + esc(p.account) + '"' : ' disabled') +
        ' title="' + esc([used ? '已在流程中，点击配置' : '点击添加到末尾', resetText(p)].filter(Boolean).join('\n')) + '" aria-label="' + esc(name + (used ? '，已在流程中，打开配置' : '，添加至「' + labelOf(id) + '」末尾')) + '">' +
        '<span class="n-top"><b>' + esc(name) + '</b>' + say + '</span>' +
        '<span class="q-row' + (w.unlimited || w.left === null ? '' : level(w.left)) + '">' + (w.label ? '<span class="q-name">' + esc(w.label) + '</span>' : '') + bar(w) + '<span class="q-left">' + leftText(w) + '</span></span></button>';
    }).join('');
    return '<div class="board-pool"><h3>可用的 AI</h3><div class="pool-list">' + (rows || '<span class="muted">暂无账号名单</span>') + '</div></div>';
  }

  function tabs() {
    const now = tab();
    return '<div class="board-tabs"><div class="tab-list" role="tablist" aria-label="哪类活">' + lanes().map(function (l) {
      const on = l.id === now, v = view(l.id), way = route(l.id), live = liveOf(l.id);
      const who = v.emptied ? '<span class="bad">不自动派活</span>' : !way.known ? '' : way.picked ? '给 ' + esc(nameOf(way.picked)) : '<span class="warn">无人可用，排队</span>';
      const busy = [live.running.length ? '运行中 ' + live.running.length : '', live.queued.length ? '排队 ' + live.queued.length : ''].filter(Boolean).join(' · ');
      return '<button type="button" role="tab" class="board-tab' + (on ? ' active' : '') + '" data-tab="' + esc(l.id) + '" data-k="tab-' + esc(l.id) + '" aria-selected="' + on + '" tabindex="' + (on ? 0 : -1) + '" title="' + esc(l.note) + '"><b>' + esc(l.name) + '</b><small>' + ([who, busy].filter(Boolean).join(' · ') || '&nbsp;') + '</small></button>';
    }).join('') + '</div><button type="button" class="tab-new" data-lane-new data-k="new" title="新建类别" aria-label="新建类别">＋</button></div>';
  }

  function head(id) {
    const v = view(id), l = laneOf(id);
    const from = v.from === 'default' ? '未配置，按默认分工' : v.from === 'global' ? '跟随全局' : '';
    return '<div class="flow-head-row"><span class="lane-note">' + esc(l.note) + '</span>' + (from ? '<span class="board-from">' + from + '</span>' : '') +
      '<span class="lane-acts"><button type="button" class="link-btn" data-lane-edit data-k="edit">' + (id === 'other' ? '改说明' : '编辑') + '</button>' + (id === 'other' ? '' : '<button type="button" class="link-btn off" data-lane-del data-k="del">删除</button>') + '</span></div>';
  }

  function live(id) {
    const now = liveOf(id), run = now.running.length, wait = now.queued.length;
    if (!run && !wait) return '<div class="board-row muted">暂无运行中任务</div>';
    const rows = now.running.map(function (t) { return '<li>' + esc(t.name) + '<span class="muted">' + esc(nameOf(t.account)) + '</span></li>'; })
      .concat(now.queued.map(function (t) { return '<li>' + esc(t.name) + '<span class="warn">' + esc(t.waitingFor || t.statusText || '排队') + '</span></li>'; }));
    return '<details class="board-row" data-live' + (state.openLive ? ' open' : '') + '><summary data-k="live">' + [run ? '运行中 ' + run + ' 个' : '', wait ? '排队 ' + wait + ' 个' : ''].filter(Boolean).join('，') + '</summary><ul>' + rows.join('') + '</ul></details>';
  }

  function relay() {
    const r = relayNow(), off = editable() ? '' : ' disabled';
    return '<div class="board-row board-relay"><label><input type="checkbox" data-relay="on" data-k="relay-on"' + (r.on ? ' checked' : '') + off + '>额度快用完时自动换 AI 接着做</label>' +
      '<label>交互窗口剩余低于 <input type="number" min="0" max="100" step="1" value="' + r.startBelow + '" data-relay="startBelow" data-k="relay-below"' + off + '>% 时交接</label>' +
      '<label>后台任务剩余低于 <input type="number" min="0" max="100" step="1" value="' + r.backgroundBelow + '" data-relay="backgroundBelow" data-k="relay-background"' + off + '>% 时交接</label>' +
      '<label><input type="number" min="0" max="600" step="5" value="' + r.waitMinutes + '" data-relay="waitMinutes" data-k="relay-wait"' + off + '> 分钟内重置则等原账号</label></div>';
  }

  function top() {
    const own = state.who === GLOBAL ? null : scope(), kind = own && untilKind(own.until);
    const seg = function (list, attr, now, label) {
      return '<span class="segmented" role="group" aria-label="' + label + '">' + list.map(function (x) {
        return '<button type="button" class="seg-btn' + (now === x[0] ? ' active' : '') + '" data-' + attr + '="' + x[0] + '" data-k="' + attr + '-' + x[0] + '" aria-pressed="' + (now === x[0]) + '">' + x[1] + '</button>';
      }).join('') + '</span>';
    };
    const can = !state.saving, layer = scope();
    return '<div class="board-top"><h2>派活看板</h2>' +
      '<select class="board-select who" data-who data-k="who" aria-label="谁来派"><option value="' + GLOBAL + '">全局默认</option>' + (state.data.windowList || []).map(function (w) {
        return '<option value="' + esc(w.id) + '"' + (state.who === w.id ? ' selected' : '') + '>' + esc(w.name) + (w.own ? '（单独设置）' : '') + '</option>';
      }).join('') + '</select>' +
      (state.who === GLOBAL ? '' : seg([['0', '跟全局'], ['1', '单独设置']], 'own', own ? '1' : '0', '这个窗口照谁的') + (own ? seg(UNTIL, 'until', kind, '管多久') : '')) +
      seg(S.LEVELS, 'level', state.level, '看哪种难度的活') +
      '<span class="board-acts"><button type="button" class="btn btn-sm btn-secondary" data-undo data-k="undo"' + (state.undo && can ? '' : ' disabled') + '>撤销</button>' +
      '<button type="button" class="btn btn-sm btn-secondary" data-default data-k="default"' + (can && layer && layer.lanes && layer.lanes[tab()] ? '' : ' disabled') + '>' + (state.who === GLOBAL ? '恢复默认' : '这类跟全局') + '</button></span></div>';
  }

  function html() {
    if (state.error) return '<section class="dispatch-section"><h2>派活看板</h2><div class="alert-box visible" role="alert"><span>' + esc(state.error) + '</span></div></section>';
    if (!state.data || !state.doc) return '<section class="dispatch-section"><h2>派活看板</h2><p class="dispatch-note">正在读取…</p></section>';
    const id = tab(), warn = function (text) { return '<div class="alert-box visible warn" role="status"><span>' + text + '</span></div>'; };
    return '<section class="dispatch-section board">' + top() + ((state.data.problems || []).length ? warn(esc(state.data.problems.join('；'))) : '') +
      (state.data.error ? warn('无法读取调度数据：' + esc(state.data.error) + '。顺序修改仍可保存。') : '') + tabs() +
      '<div class="board-stage"><div class="board-main"><div class="board-flow' + (editable() ? '' : ' readonly') + '" role="tabpanel" aria-label="' + esc(labelOf(id)) + '">' + head(id) + flow(id) + '</div>' + live(id) + relay() + '</div>' + pool(id) + panel(id) + '</div></section>';
  }

  // ---- 放到页面上 ----
  let host = null;
  function find(k) { return [...host.querySelectorAll('[data-k]')].find(function (x) { return x.getAttribute('data-k') === k; }); }
  /** force：拖着切标签时也要画。别的时候手里拖着东西、正在拉滑块，都先不画，做完补上。 */
  function render(force) {
    if (!host || (force !== true && (state.dragging || state.sliding))) return;
    const next = html();
    if (host.__html !== next) {
      const on = document.activeElement, kept = state.focus || (on && host.contains(on) && on.getAttribute('data-k')) || '';
      const list = host.querySelector('.tab-list'), left = list ? list.scrollLeft : 0, was = list && list.querySelector('.active');
      host.innerHTML = next;
      host.__html = next;
      const now = host.querySelector('.tab-list'), active = now && now.querySelector('.active');
      if (now) {
        now.scrollLeft = left;
        now.addEventListener('wheel', wheelTabs, { passive: false }); // 只挂在这一行上：挂到整块上，平常滚页面也得等它
      }
      if (active && (!was || was.getAttribute('data-tab') !== active.getAttribute('data-tab'))) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      fit();
      let el = kept && find(kept);
      if ((!el || el.disabled) && kept && state.panel) el = find('node-' + state.panel); // 按钮用完变灰了，落回那个节点
      if (el) el.focus({ preventScroll: true });
      state.focus = '';
    } else fit();
  }
  /** 标签放不下时，滚轮横着滚。拖着的时候归 board-drag.js 管，滚的是页面。 */
  function wheelTabs(e) {
    const list = e.currentTarget;
    if (e.ctrlKey || state.dragging || list.scrollWidth <= list.clientWidth) return;
    e.preventDefault();
    list.scrollLeft += e.deltaY || e.deltaX;
  }
  /** 横着放得下就横着，放不下竖着；窄了「可用的 AI」吸到底部；设置框贴着节点。 */
  function fit() {
    const board = host.querySelector('.board'), chart = host.querySelector('.flow');
    if (!board || !chart || !host.clientWidth) return;
    board.classList.toggle('docked', host.clientWidth < DOCK);
    chart.classList.add('across');
    if (chart.scrollWidth > chart.clientWidth + 1) chart.classList.remove('across');
    const box = host.querySelector('.flow-panel'), at = box && find('node-' + state.panel);
    if (!at) return;
    const stage = host.querySelector('.board-stage').getBoundingClientRect(), r = at.getBoundingClientRect(), v = visible();
    const under = r.bottom + 6 + box.offsetHeight <= v.bottom || r.top - 6 - box.offsetHeight < v.top;
    box.style.left = Math.max(0, Math.min(r.left - stage.left, stage.width - box.offsetWidth)) + 'px';
    box.style.top = (under ? r.bottom + 6 : r.top - 6 - box.offsetHeight) - stage.top + 'px';
  }
  /** 看得见图的上下边：上面是吸顶的标签，下面是吸底的「可用的 AI」。 */
  function visible() {
    const box = scroller().getBoundingClientRect(), bar = host.querySelector('.board-tabs'), low = host.querySelector('.docked .board-pool');
    return { top: Math.max(box.top, bar ? bar.getBoundingClientRect().bottom : 0), bottom: Math.min(box.bottom, low ? low.getBoundingClientRect().top : Infinity) };
  }

  // ---- 点 ----
  function closePanel() { state.focus = 'node-' + state.panel; state.panel = null; render(); }
  function onClick(e) {
    const t = e.target, hit = function (name) { const el = t.closest('[data-' + name + ']'); return el && !el.disabled ? el : null; }, of = function (el, name) { return el.getAttribute('data-' + name); };
    let el;
    if ((el = hit('tab'))) { state.tab = of(el, 'tab'); state.panel = null; return render(); }
    if (hit('lane-new')) return askLane('');
    if (hit('lane-edit')) return askLane(tab());
    if (hit('lane-del')) return removeLane(tab());
    if ((el = hit('level'))) { state.level = of(el, 'level'); return render(); }
    if ((el = hit('own'))) return setOwn(of(el, 'own') === '1');
    if ((el = hit('until'))) return change('已改', function () { scope().until = untilFor(of(el, 'until')); });
    if ((el = hit('node'))) { const a = of(el, 'node'); state.panel = state.panel === a ? null : a; render(); return show(); }
    if ((el = hit('pool'))) { addToEnd(of(el, 'pool')); return show(); }
    if ((el = hit('act'))) return act(state.panel, of(el, 'act'));
    if ((el = hit('takes'))) return toggleLevel(state.panel, of(el, 'takes'));
    if (hit('undo')) return undo();
    if (hit('default')) return restoreDefault();
    if (state.panel && !t.closest('.flow-panel')) closePanel();
  }
  function show() { const box = host && host.querySelector('.flow-panel'); if (box) box.scrollIntoView({ block: 'nearest' }); }
  function onChange(e) {
    const t = e.target;
    if (t.matches('[data-who]')) { state.who = t.value; state.panel = null; state.undo = null; render(); return load(); }
    if (t.matches('[data-min]')) { state.sliding = false; return setAi(state.panel, 'minWeekly', Number(t.value), minText(t.value)); }
    if (t.matches('[data-max]')) return setAi(state.panel, 'max', Number(t.value), Number(t.value) ? '同时最多 ' + t.value + ' 个' : '不限个数');
    const key = t.getAttribute('data-relay');
    if (key === 'on') return setRelay('on', t.checked, t.checked ? '已开启自动交接' : '已关闭看板交接，同家自动换号仍可生效');
    if (key) return setRelay(key, Math.max(0, Math.min(key === 'waitMinutes' ? 600 : 100, Math.round(Number(t.value) || 0))), '已改');
  }
  function onInput(e) {
    if (!e.target.matches('[data-min]')) return;
    state.sliding = true;
    e.target.style.setProperty('--p', e.target.value / 0.9 + '%');
    e.target.closest('.p-row').querySelector('output').textContent = minText(e.target.value);
  }
  function onKey(e) {
    if (e.key === 'Escape' && state.panel) { e.stopPropagation(); return closePanel(); }
    const on = e.target.closest('[data-tab]'), step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!on || !step) return;
    e.preventDefault();
    const all = lanes(), next = all[(all.findIndex(function (l) { return l.id === tab(); }) + step + all.length) % all.length];
    state.tab = next.id;
    state.panel = null;
    state.focus = 'tab-' + next.id;
    render();
  }

  // ---- 拖：抓、滚、取消在 board-drag.js，这里只说能拖什么、指着哪算什么 ----
  let hover = null; // 停在哪个标签上、从什么时候开始
  function pickUp(target) {
    const el = target.closest('[data-drag]');
    if (!el || !editable() || state.saving) return null;
    return { el: el, account: el.getAttribute('data-drag'), from: el.getAttribute('data-from') || null };
  }
  function aimAt(held, x, y) {
    const on = document.elementFromPoint(x, y), at = function (css) { const el = on && on.closest(css); return el && host.contains(el) ? el : null; };
    const over = at('[data-tab]');
    if (over) return aimTab(held, over, x);
    hover = null;
    const back = at('.board-pool');
    if (back) return held.from ? { box: back, say: '从「' + labelOf(held.from) + '」移除', still: true, lane: null } : { say: '', still: true, idle: true };
    const area = at('.board-flow');
    if (!area) return null;
    const id = tab(), steps = view(id).steps, boxes = [...area.querySelectorAll('.flow-stage')];
    if (!boxes.length) return { box: area.querySelector('.flow-empty'), say: '放在这里', lane: id, to: { at: 0 } };
    const to = S.spotIn(boxes.map(function (b) { return b.getBoundingClientRect(); }), x, y, area.querySelector('.flow').classList.contains('across'));
    const here = S.stepOf(steps, held.account) >= 0;
    if (here && (held.from === id || !held.from) && S.same(S.place(steps, S.newAi(held.account), to), steps)) return null; // 还是原来的位置
    if (to.at !== undefined) return { box: area.querySelector('[data-slot="' + to.at + '"]'), say: '插在这里', lane: id, to: to };
    const others = steps[to.with].ais.filter(function (a) { return a.account !== held.account; }).map(function (a) { return nameOf(a.account); });
    return { box: boxes[to.with], say: others.length ? '和 ' + others.join('、') + ' 并行' : '放在这里', lane: id, to: to };
  }
  // 停在别的标签上半秒就切过去，接着选位置；没等切就松手，放到那类活的最后
  function aimTab(held, el, x) {
    const id = el.getAttribute('data-tab'), now = Date.now(), list = el.parentNode, box = list.getBoundingClientRect();
    // 标签一行放不下时，拖到两头就接着往外滚
    if (x < box.left + 36) list.scrollLeft -= 6; else if (x > box.right - 36) list.scrollLeft += 6;
    if (id !== tab()) {
      if (!hover || hover.id !== id) hover = { id: id, since: now };
      if (now - hover.since >= HOLD) {
        hover = null;
        state.tab = id;
        render(true);
        el = find('tab-' + id);
      }
    }
    if (id === held.from) return { say: '', still: true, idle: true };
    return { box: el, say: '添加至「' + labelOf(id) + '」末尾', still: true, lane: id, to: { at: view(id).steps.length } };
  }
  function putDown(held, aim) {
    if (aim.idle) return;
    return drop(held.account, held.from, aim.lane, aim.to);
  }

  function bind(el) {
    if (host === el) return;
    // 外面那页整块重画了：把原来这块原样接回去，正开着的设置框、滚到哪都不丢
    if (host) { el.replaceWith(host); return render(); }
    host = el;
    host.__html = null;
    host.addEventListener('click', onClick);
    host.addEventListener('change', onChange);
    host.addEventListener('input', onInput);
    host.addEventListener('keydown', onKey);
    host.addEventListener('toggle', function (e) { if (e.target.matches('[data-live]')) state.openLive = e.target.open; }, true);
    let before = '';
    window.BoardDrag.attach(host, { scroller: scroller, view: visible, pick: pickUp, aim: aimAt, drop: putDown,
      hold: function (on) { state.dragging = on; if (!on) { render(); api.onRest(); } },
      onStart: function (held) { before = tab(); hover = null; state.held = held; },
      onEnd: function (dropped) {
        state.held = null;
        hover = null;
        if (!dropped) state.tab = before; // 取消就回到原来那个标签
      } });
    if (window.ResizeObserver) new ResizeObserver(fit).observe(host);
    render();
  }

  async function load(options) {
    if (state.saving) return;
    const mine = ++turn;
    try {
      const data = await apiGet('/api/board' + (state.who === GLOBAL ? '' : '?window=' + encodeURIComponent(state.who)));
      if (mine !== turn) return;
      state.data = data;
      // 自己正在改的那一份不被刷新冲掉；别的页面改过（版本变了）才换成新的
      if (!state.doc || data.rev !== state.rev) {
        state.doc = { lanes: data.lanes, global: data.global, windows: data.windows };
        state.rev = data.rev;
        if (!options || !options.keepPanel) { state.panel = null; state.undo = null; }
      }
      state.error = '';
    } catch (_) {
      if (mine !== turn) return;
      state.error = '读取派活看板失败，请刷新重试。';
    }
    render();
  }

  const api = { bind: bind, load: load, render: render, html: html, state: state,
    onRest: function () {}, // 拖完了叫一声，外面那页把拖的时候攒下的重画补上
    // 只给测试：换掉数据直接看画出来什么；直接做一次改动，看落下来的那一份
    set: function (data) { state.data = data; state.doc = { lanes: data.lanes, global: data.global, windows: data.windows }; state.rev = data.rev || ''; },
    act: { drop: drop, addToEnd: addToEnd, act: act, setAi: setAi, toggleLevel: toggleLevel, restoreDefault: restoreDefault, setOwn: setOwn, setRelay: setRelay, saveLane: saveLane, removeLane: removeLane, undo: undo } };
  return api;
};
