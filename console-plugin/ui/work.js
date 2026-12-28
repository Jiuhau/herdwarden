// Background tasks for the workbench, and what they put on the to-do page. Window rows themselves stay in workbench.js.
// Everything a task says is put on the page as escaped text, never as markup.
'use strict';

window.createWorkView = function (app) {
  const { esc, highlightText, formatClock, formatFullTime, formatDuration, showToast, apiGet, apiPost, copyText, focusWindow } = app;
  const $ = function (id) { return document.getElementById(id); };

  const TIERS = [['now', '立即'], ['step', '当前步骤后'], ['restart', '停下再续']];
  const TIER_TEXT = { now: '立即', step: '当前步骤后', restart: '停下再续', turn: '新一轮' };
  const TIER_HINT = { now: '它马上就看到，正在做的这步会被打断。', step: '它做完手上这一步就看到，不打断。', restart: '先停下现在这轮，再带着你的话接着做。' };
  const CATEGORIES = { dev: '开发', docs: '文档', reverse: '逆向', ui: '界面', memory: '内存', emulator: '模拟器', general: '一般' };
  const KINDS = { running: 'running', permission: 'attention', queued: 'transition', continued: 'transition', 'taken-over': 'transition', unverified: 'danger', unclear: 'attention',
    refused: 'danger', quota: 'danger', crashed: 'danger', failed: 'danger' };
  const ENDED = ['done', 'stopped', 'refused', 'quota', 'crashed', 'unclear', 'failed', 'merged'];
  const TABS = [['process', '过程'], ['result', '结果'], ['prompt', '任务原文'], ['files', '改动的文件']];
  const STRAY_MS = 86400000;
  const ENDED_SHOWN = 5;
  const PROCESS_MS = 3000;

  const state = {
    loaded: false, info: { state: 'down', message: '', alerts: [], paused: {} }, tasks: [], byParent: new Map(),
    more: new Set(), selected: null, detail: null, detailError: '', tab: null, rows: null, files: null,
    segment: null, open: new Set(), tier: 'step', busy: '', prepend: false, focusTask: null
  };

  // ---------- painting without flicker ----------
  // The shell owns these; the to-do page paints the same way.
  const paint = app.paint, paintList = app.paintList, notice = app.notice;

  // ---------- facts about a task ----------
  function isEnded(task) { return ENDED.includes(task.status.code); }

  function bucket(task) {
    if (task.status.code === 'queued') return 'queued';
    if (!isEnded(task)) return 'running';
    // 并进别的任务的没有结果可验收，留下的旧提醒不算
    if (task.status.code === 'merged') return 'ended';
    // 「结果不明」也一样：主窗取过结果（消息都签收了）就算看过，不再一直挂在「等主窗看」
    return task.unread > 0 ? 'review' : 'ended';
  }

  function pill(task) {
    const s = task.status;
    const kind = KINDS[s.code] || (bucket(task) === 'review' ? 'review' : 'idle');
    const note = s.quiet ? ' · ' + (s.note || '很久没动静') : s.code === 'queued' && s.waitingFor ? ' · 等「' + s.waitingFor + '」' : '';
    const title = s.code === 'queued' && s.held ? ' title="' + esc(s.held) + '"' : '';
    return '<span class="status-pill ' + kind + '"' + title + '><span class="dot' + (s.code === 'running' && !s.quiet && !s.background ? ' pulse' : '') + '"></span><span class="pill-text">' +
      esc(s.label + (s.code === 'done' && task.unread ? '，等验收' : '') + note + (task.handoffs ? ' · 续接 ' + task.handoffs + ' 次' : '')) + '</span></span>';
  }

  function since(task) {
    return isEnded(task) ? formatClock(task.status.since) : '已 ' + (formatDuration(Math.max(0, Date.now() - task.status.since)) || '0秒');
  }

  function accountKey(account) { return account || '__unknown__'; }

  function matchesAccount(task, accountFilter) { return !accountFilter || accountKey(task.account) === accountFilter; }

  function isStrayVisible(task, q) {
    return Boolean(q) || !isEnded(task) || (bucket(task) === 'review' && Date.now() - task.status.since < STRAY_MS);
  }

  function matches(task, q) {
    if (!q) return true;
    const cmd = app.accountCommand ? app.accountCommand(task.account) : '';
    return [task.name, task.client, cmd, app.accountLabel(task.account), task.model, task.effort, task.status.label, task.cwd, task.parentName, task.id, '后台任务']
      .some(function (v) { return v && String(v).toLowerCase().includes(q); });
  }

  function tasksOf(session) { return (session && state.byParent.get(session)) || []; }

  function visible(list, q, accountFilter) {
    return list.filter(function (t) { return (!accountFilter || !isEnded(t)) && matchesAccount(t, accountFilter) && matches(t, q); });
  }

  // ---------- the list ----------
  function row(task, q) {
    const selected = state.selected === task.id;
    const who = (app.accountCommand && app.accountCommand(task.account)) || task.client;
    const when = since(task);
    const meta = [highlightText(who, q), task.model ? highlightText(task.model, q) : '', task.effort ? highlightText(task.effort, q) : '', esc(when)].filter(Boolean).join(' · ');
    const metaTitle = [who, task.model, task.effort, when].filter(Boolean).join(' · ');
    return '<li class="tree-item' + (selected ? ' selected-branch' : '') + '">' +
      '<div class="child-node task-node' + (selected ? ' selected' : '') + '" data-task="' + esc(task.id) + '" data-key="task-' + esc(task.id) +
        '" tabindex="0" role="button" aria-pressed="' + selected + '" title="' + esc(task.name) + '">' +
        '<div class="node-name">' + highlightText(task.name, q) + '</div>' +
        '<div class="node-foot">' + pill(task) + '<span class="node-meta" title="' + esc(metaTitle) + '">' + meta + '</span></div>' +
      '</div></li>';
  }

  // For the window's own page: what is still going on first, then the latest results.
  function jobs(session) {
    const order = { running: 0, queued: 0, review: 1, ended: 2 };
    return tasksOf(session).slice().sort(function (a, b) { return order[bucket(a)] - order[bucket(b)] || b.status.since - a.status.since; })
      .map(function (t) {
        const b = bucket(t);
        return { id: t.id, name: t.name, bucket: b, ended: b === 'ended',
          html: pill(t) + '<span class="job-name">' + esc(t.name) + '</span><time>' + esc(since(t)) + '</time>' };
      });
  }

  function rows(list, q, group, accountFilter) {
    const shown = visible(list, q, accountFilter);
    const active = shown.filter(function (t) { return bucket(t) !== 'ended'; });
    const ended = shown.filter(function (t) { return bucket(t) === 'ended'; });
    const limit = state.more.has(group) ? Infinity : q ? 50 : ENDED_SHOWN;
    const hidden = Math.max(0, ended.length - limit);
    return active.concat(ended.slice(0, limit)).map(function (t) { return row(t, q); }).join('') +
      (hidden ? '<li class="tree-item"><button type="button" class="more-btn" data-more="' + esc(group) + '" data-key="more-' + esc(group) + '">还有 ' + hidden + ' 个已结束的，点开看</button></li>' : '');
  }

  // Work whose window was closed. Finished work nobody will collect is only found by searching, so it does not pile up here.
  function strayGroups(sessions, q, accountFilter) {
    const groups = [];
    state.byParent.forEach(function (list, parent) {
      if (sessions.has(parent)) return;
      const open = visible(list, q, accountFilter).filter(function (t) { return isStrayVisible(t, q); });
      if (open.length) groups.push({ parent: parent, list: list, open: open });
    });
    return groups;
  }

  function strays(sessions, live, q, accountFilter) {
    const groups = strayGroups(sessions, q, accountFilter).map(function (group) {
      const parent = group.parent, list = group.list, shown = visible(group.open, q, accountFilter);
      const html = rows(group.open, q, parent, accountFilter);
      const name = list.map(function (t) { return t.parentName; }).find(Boolean) || '没留下名字的窗口';
      const hasReview = shown.some(function (t) { return bucket(t) === 'review'; });
      const allEnded = shown.every(isEnded);
      const ackBtn = live && hasReview
        ? '<button type="button" class="btn btn-sm btn-secondary" data-ack-from="' + esc(parent) + '" data-key="ack-from-' + esc(parent) + '"' +
          (state.busy ? ' disabled' : '') + '>' + (state.busy === 'ack-from:' + parent ? '请稍等…' : allEnded ? '知道了' : '已结束的知道了') + '</button>'
        : '';
      return '<article class="cluster"><div class="main-node gone"><div class="node-name">' + highlightText(name, q) + '</div>' +
        (live ? '<div class="node-foot"><button type="button" class="btn btn-sm btn-secondary" data-transfer-from="' + esc(parent) + '" data-key="from-' + esc(parent) + '">交给别的窗口</button>' + ackBtn + '</div>' : '') +
        '</div><div class="children-branch"><ul class="tree-list">' + html + '</ul></div></article>';
    });
    if (!groups.length) return '';
    return '<section class="map-section strays"><h2 class="section-title">' + (live ? '窗口关了，活还没收尾' : '暂时对不上窗口的任务') + '</h2>' +
      hint(live ? '派它们的窗口已经关了。还没跑完的可以交给别的窗口接着收，已经结束的看过后点「知道了」就能收掉。' : '现在读不到窗口，读到后会自动归位。') +
      '<div class="cluster-list">' + groups.join('') + '</div></section>';
  }

  // 沿用「窗口告知」那套：点「知道了」就记下，下次再出事才重新出现
  function dismissButton(a) {
    return '<button type="button" class="btn btn-sm" data-dismiss-alert="' + esc(a.dismiss) + '"' +
      (a.detail ? ' title="' + esc(a.detail) + '"' : '') + '>知道了</button>';
  }

  function startButton() {
    return '<button type="button" class="btn btn-sm btn-primary" data-start-scheduler data-key="start"' + (state.info.starting ? ' disabled' : '') + '>' +
      (state.info.starting ? '正在启动…' : '启动调度程序') + '</button>';
  }

  function banner() {
    const info = state.info;
    if (!state.loaded) return '';
    if (info.state === 'down') {
      return notice((info.startError || info.message || '调度程序没启动').replace(/。$/, '') + '。窗口照常能看' +
        (state.tasks.length ? '，下面的后台任务是断开前的样子。' : '，后台任务要启动它才看得到。'), startButton());
    }
    if (info.state === 'error') return notice(info.message, '', true);
    return (info.backend === false ? notice('后台正在重新启动，任务暂时动不了。') : '') +
      info.alerts.map(function (a) {
        return notice(a.message + (a.count > 1 ? '（' + a.count + ' 次）' : '') + ' · ' + formatClock(a.at), a.dismiss ? dismissButton(a) : '');
      }).join('');
  }

  // Not a warning: it sits at the end of the list, where the older tasks would have been.
  function limitNote() {
    return state.loaded && state.info.state === 'up' && state.info.limited ? hint('更早的任务没列出来，这里只有最近 ' + state.tasks.length + ' 个。') : '';
  }

  // ---------- loading ----------
  let loading = null;
  let again = false;

  async function fetchTasks() {
    try {
      const data = await apiGet('/api/tasks');
      state.info = data;
      if (data.state === 'up') {
        state.tasks = data.tasks;
        state.byParent = new Map();
        data.tasks.forEach(function (t) {
          if (!state.byParent.has(t.parent)) state.byParent.set(t.parent, []);
          state.byParent.get(t.parent).push(t);
        });
      }
    } catch (_) {
      state.info = Object.assign({}, state.info, { state: 'error', message: '读取后台任务失败，稍后自动再试。' });
    }
    state.loaded = true;
    app.renderList();
  }

  function load() {
    if (loading) {
      again = true;
      return loading;
    }
    loading = fetchTasks().finally(function () {
      loading = null;
      if (again) {
        again = false;
        load();
      }
    });
    return loading;
  }

  function changed(event) {
    load();
    if (state.selected && (event.all || event.tasks.includes(state.selected))) loadDetail();
    if (app.page() === 'todo') app.todo.load();
    app.renderDrawer();
  }

  async function loadDetail() {
    const id = state.selected;
    if (!id) return;
    try {
      const data = await apiPost('/api/tasks/show', { task: id });
      if (state.selected !== id) return;
      state.detail = data.task;
      state.detailError = '';
    } catch (err) {
      if (state.selected !== id) return;
      state.detailError = err.message;
    }
    renderDetail();
    loadTab();
  }

  // While it works the process matters, afterwards only the result. Other tabs are picked under "more".
  function tabOf(task) { return state.tab || (task && isEnded(task) ? 'result' : 'process'); }

  function loadTab() {
    const tab = tabOf(current());
    if (tab === 'process') loadProcess();
    if (tab === 'files') loadFiles();
  }

  let processBusy = false;
  let autoOlder = {};
  async function loadProcess(older) {
    const id = state.selected;
    const task = current();
    if (!id || processBusy || (older && !(state.rows && state.rows.cursor)) || (task && task.status.code === 'queued')) return;
    processBusy = true;
    const segment = state.segment;
    const round = (task && task.handoffs) || 0;
    if (state.rows && state.rows.round !== round) {
      state.rows = null;
      older = false;
    }
    try {
      const page = await apiPost('/api/tasks/process', Object.assign({ task: id }, segment ? { segment: segment } : {}, older ? { before: state.rows.cursor } : {}));
      if (state.selected === id && state.segment === segment) {
        state.rows = mergeRows(state.rows, page, older);
        state.rows.round = round;
        state.prepend = Boolean(older);
      }
    } catch (err) {
      if (state.selected === id) state.rows = Object.assign(state.rows || { older: [], tail: [], round: round }, { error: err.message });
    } finally {
      processBusy = false;
    }
    if (state.selected === id && state.segment === segment) {
      renderBody();
      // Steps fold away, so keep reading back a few pages until there is something said to show.
      const r = state.rows;
      const talk = r && r.older.concat(r.tail).some(function (x) { return x.kind === 'user' || x.kind === 'ai'; });
      if (autoOlder.id !== id + ':' + segment) autoOlder = { id: id + ':' + segment, n: 0 };
      if (r && !r.error && !talk && r.hasOlder && autoOlder.n < 4) { autoOlder.n += 1; loadProcess(true); }
    } else loadTab();
  }

  // The newest page slides forward as work goes on. Rows that slid out of it move to the older part.
  function mergeRows(known, page, older) {
    const fresh = { older: [], tail: page.entries, cursor: page.cursor, hasOlder: page.hasOlder, error: '' };
    if (!known || !known.tail.length) return fresh;
    if (older) return { older: page.entries.concat(known.older), tail: known.tail, cursor: page.cursor, hasOlder: page.hasOlder, error: '' };
    const first = page.entries.length ? page.entries[0].at : 0;
    if (page.hasOlder && known.tail[known.tail.length - 1].at < first) return fresh; // a gap: start over from the new page
    const kept = known.older.concat(known.tail.filter(function (r) { return r.at < first; }));
    if (!kept.length) return fresh;
    return { older: kept, tail: page.entries, cursor: known.cursor, hasOlder: known.hasOlder, error: '' };
  }

  async function loadFiles() {
    const id = state.selected;
    let files;
    try {
      files = await apiPost('/api/tasks/files', { task: id });
    } catch (err) {
      files = { error: err.message };
    }
    if (state.selected !== id) return;
    state.files = files;
    renderBody();
  }

  // ---------- detail ----------
  function select(id) {
    if (state.selected === id) return;
    state.selected = id;
    state.detail = null;
    state.detailError = '';
    state.rows = null;
    state.segment = null;
    state.files = null;
    state.tab = null;
    state.open.clear();
    state.tier = 'step';
    if (id) loadDetail();
  }

  function current() {
    return state.tasks.find(function (t) { return t.id === state.selected; }) || state.detail;
  }

  function shell() {
    const box = $('mapInspector');
    if (box.__task === state.selected) return;
    box.__task = state.selected;
    box.__html = null;
    box.innerHTML = '<div id="taskHead" class="task-head"></div>' +
      '<div class="task-tabs" role="tablist" aria-label="任务内容" id="taskTabs"></div>' +
      '<div class="task-body" id="taskBody" tabindex="0" role="tabpanel"><div id="taskTop"></div><div id="taskRows"></div></div>' +
      '<form class="task-compose" id="taskCompose"><div id="taskTiers"></div>' +
        '<div class="compose-row"><textarea id="taskText" class="form-control" rows="2" maxlength="20000" aria-label="要对它说的话"></textarea>' +
        '<button type="submit" class="btn btn-primary" id="taskSend"></button></div></form>';
  }

  function button(action, label, extra) {
    return '<button type="button" class="btn btn-sm ' + (extra || 'btn-secondary') + '" data-act="' + action + '" data-key="act-' + action + '"' + (state.busy ? ' disabled' : '') + '>' +
      (state.busy === action ? '请稍等…' : label) + '</button>';
  }

  // Its words went into another task, so that one is where to look.
  function mergedBox(task) {
    const id = task.status.mergedInto;
    const into = state.tasks.find(function (t) { return t.id === id; });
    return '<div class="task-note"><strong>已经并进别的任务，这一个不再单独做。</strong><p>并进了：' + (into
      ? '<button type="button" class="jump-link" data-task="' + esc(into.id) + '" data-key="merged-into">' + esc(into.name) + '</button>'
      : '任务 ' + esc(String(id).slice(0, 8))) + '</p></div>';
  }

  function takeoverBox(task) {
    const t = task.takeover || {};
    const opening = t.state === 'opening';
    const manual = t.line && !opening && !t.paneId;
    let html = '<strong>' + (opening ? '正在打开窗口，终端就绪后接上原来的会话…' : '现在由你在终端里操作，后台不会碰它。') + '</strong>';
    if (t.error) html += '<p class="bad">' + esc(t.error) + '</p>';
    if (!opening) html += '<p>' + (t.paneId ? '窗口关掉后会自动放回后台。' : '终端关掉后，点「放回后台」，之后才能在这里续跑。') + '</p>';
    if (manual) {
      html += '<p>在 <code>' + esc(t.cwd) + '</code> 运行：</p><pre class="plain boxed">' + esc(t.line) + '</pre>' +
        (t.notes || []).map(function (n) { return '<p>· ' + esc(n) + '</p>'; }).join('');
    } else if (!opening && !t.paneId) {
      html += '<p>这次接管不是从中控台点的，这里没有续接命令。</p>';
    }
    return '<div class="task-note">' + html + '<div class="btn-row">' + (t.paneId ? button('focus', '跳到那个窗口', 'btn-primary') : '') +
      (manual ? button('copy-line', '复制续接命令') : '') + button('release', '放回后台') + '</div></div>';
  }

  function factsOf(task, main) {
    const d = state.detail;
    const picked = d ? (d.chosenBy === 'user' ? '你点名的：“' + (d.userQuote || '') + '”' : '主窗选的') + '。' + (d.reason || '') + (d.pickHow ? '（账号：' + d.pickHow + '）' : '') : '';
    return [
      ['谁在做', [app.accountLabel(task.account) === task.account ? task.client + ' · ' + task.account : app.accountLabel(task.account), task.model, task.effort].filter(Boolean).join(' · ')],
      ['难度', task.difficultyText || '没填'],
      ['谁选的', picked],
      ['归哪个窗口', main ? main.name : (task.parentName || '没留下名字') + (app.windowsLive() ? '（窗口已不在）' : '')],
      ['目录', task.cwd],
      ['时间', '派于 ' + formatFullTime(task.createdAt) + (task.runs > 1 ? '，跑过 ' + task.runs + ' 轮' : '') + (task.handoffs ? '，续接 ' + task.handoffs + ' 次' : '')],
      ['模拟器', (task.devices || []).join('、')],
      ['类别', CATEGORIES[task.category] || task.category]
    ].filter(function (f) { return f[1]; });
  }

  function renderDetail() {
    if (!state.selected) return false;
    const task = current();
    const box = $('mapInspector');
    if (!task) {
      box.__task = null;
      paint(box, '<div class="empty-state"><h3>' + (state.detailError ? '打不开这个任务' : '正在读取任务…') + '</h3><p>' + esc(state.detailError) + '</p></div>');
      return true;
    }
    shell();
    const code = task.status.code;
    const main = app.windowOf(task.parent);
    const taking = code === 'taken-over' || task.takeover?.state === 'opening';
    const more = state.open.has('more');
    paint($('taskHead'),
      '<div class="task-title"><div class="task-line"><span class="role-badge task">后台任务</span>' + pill(task) + '</div>' +
        '<button type="button" class="icon-close-btn" data-act="close" data-key="act-close" aria-label="关闭详情">✕</button></div>' +
      '<h2 class="inspector-title" title="' + esc(task.name) + '">' + esc(task.name) + '</h2>' +
      (task.takeoverError ? notice(task.takeoverError) : '') +
      (state.detailError && state.info.state !== 'down' ? notice(state.detailError) : '') + (taking ? takeoverBox(task) : '') + (code === 'merged' ? mergedBox(task) : '') +
      '<div class="btn-row">' +
        (isEnded(task) && bucket(task) === 'review' && !main && app.windowsLive() ? button('ack', '知道了') : '') +
        (task.status.background?.notice && task.status.background.collectable ? button('collect', '就按这份结果收') : '') +
        (isEnded(task) || code === 'taken-over' ? '' : button('stop', code === 'queued' ? '取消排队' : '停止', 'btn-danger-soft')) +
        (!taking && task.sessionId ? button('takeover', '接管到终端') : '') +
        '<button type="button" class="btn btn-sm btn-secondary" data-open="more" data-key="act-more" aria-expanded="' + more + '">' + (more ? '收起' : '更多') + '</button>' +
      '</div>' + (more ? '<div class="btn-row">' + (main ? button('main', '跳到主窗') : '') + button('transfer', '交给别的窗口') + button('redo', '换 AI 重做') + '</div>' +
        '<div class="kv-grid">' + factsOf(task, main).map(function (f) { return '<div class="kv-key">' + f[0] + '</div><div class="kv-val">' + esc(f[1]) + '</div>'; }).join('') + '</div>' : ''));
    $('taskTabs').style.display = more ? '' : 'none';
    paint($('taskTabs'), !more ? '' : TABS.map(function (t) {
      const on = tabOf(task) === t[0];
      return '<button type="button" role="tab" class="seg-btn' + (on ? ' active' : '') + '" data-tab="' + t[0] + '" data-key="tab-' + t[0] + '" aria-selected="' + on + '" tabindex="' + (on ? 0 : -1) + '">' + t[1] + '</button>';
    }).join(''));
    renderBody();
    renderCompose(task);
    return true;
  }

  function tierPicker() {
    const real = state.detail && state.detail.tiers;
    const actual = real && real[state.tier];
    return '<div class="access-dispatch" role="group" aria-label="什么时候让它看到">' + TIERS.map(function (t) {
      const on = state.tier === t[0];
      return '<button type="button" class="seg-btn' + (on ? ' active' : '') + '" data-tier="' + t[0] + '" data-key="tier-' + t[0] + '" aria-pressed="' + on + '">' + t[1] + '</button>';
    }).join('') + '</div><div class="tier-hint">' + (!actual ? '' : actual === state.tier ? TIER_HINT[actual]
      : '这家 AI 做不到「' + TIER_TEXT[state.tier] + '」，实际会「' + TIER_TEXT[actual] + '」：' + TIER_HINT[actual]) + '</div>';
  }

  function renderCompose(task) {
    const code = task.status.code;
    const ended = isEnded(task);
    const can = task.takeover?.state !== 'opening' && (ended ? Boolean(task.sessionId) : state.open.has('more') && (code === 'running' || code === 'permission'));
    $('taskCompose').style.display = can ? '' : 'none';
    if (!can) return;
    paint($('taskTiers'), ended ? '<div class="tier-hint">任务已经结束。发出去就是接着原来的会话再跑一轮，不写内容就让它接着做完。</div>' : tierPicker());
    $('taskText').placeholder = ended ? '接着说点什么（可以不写）' : '补充一句，Ctrl+Enter 发送';
    const send = $('taskSend');
    send.textContent = state.busy === 'say' ? '发送中…' : ended ? '续跑' : '发送';
    send.disabled = Boolean(state.busy);
  }

  // Laid out like the terminal: what it was told, what it says, and each tool call folded to one line.
  function processRow(r, key) {
    const open = state.open.has(key);
    const text = r.text || '';
    const time = '<time>' + esc(formatClock(r.at)) + '</time>';
    if (r.kind === 'user' || r.kind === 'ai') {
      const long = text.length > 1500;
      const shown = open || !long ? text : text.slice(0, 1500) + '…';
      const toggle = long ? '<button type="button" class="jump-link" data-open="' + esc(key) + '" data-key="open-' + esc(key) + '">' + (open ? '收起' : '展开全部') + '</button>' : '';
      if (r.kind === 'user') return '<div class="chat-turn you"><div class="chat-who">发给它的' + time + '</div><div class="chat-you">' + esc(shown) + '</div>' + toggle + '</div>';
      return '<div class="chat-turn ai"><div class="chat-who">它说' + time + '</div><div class="prose">' + window.toProse(shown, esc) + '</div>' + toggle + (open && r.cut ? hint('太长，只显示前面一部分。') : '') + '</div>';
    }
    const flat = text.replace(/\s+/g, ' ').trim();
    const head = (r.title || '').replace(/…$/, '');
    const brief = head.length > 12 && flat.startsWith(head) ? '' : flat;
    const dot = r.status === 'failed' ? 'bad' : r.status === 'running' ? 'live' : r.kind === 'tool' ? 'ok' : 'muted';
    const status = { running: '进行中', failed: '没成', canceled: '取消了' }[r.status] || '';
    const can = Boolean(text);
    return '<div class="chat-tool ' + esc(r.kind) + (open ? ' open' : '') + '">' +
      '<button type="button" class="chat-tool-line"' + (can ? ' data-open="' + esc(key) + '" data-key="open-' + esc(key) + '" aria-expanded="' + open + '"' : ' disabled') + '>' +
        '<span class="chat-dot ' + dot + '"></span><strong' + (brief ? '' : ' class="wide"') + '>' + esc(r.title) + '</strong>' +
        '<span class="chat-brief">' + esc(open ? '' : brief.slice(0, 200)) + '</span>' +
        (status ? '<span class="step-status ' + esc(r.status) + '">' + status + '</span>' : '') + time + '</button>' +
      (open ? '<pre class="plain">' + esc(text) + '</pre>' + (r.cut ? hint('太长，只显示前面一部分。') : '') : '') + '</div>';
  }

  // Only what it was told and what it said stay open; thinking and tool steps in between fold into one line.
  function processRows(all) {
    const seen = new Map();
    const out = [];
    let fold = null;
    all.forEach(function (r) {
      const base = r.key || r.at + '-' + r.kind;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      const key = n > 1 ? base + '#' + n : base;
      if (r.kind === 'user' || r.kind === 'ai') {
        fold = null;
        out.push({ key: key, html: processRow(r, key) });
        return;
      }
      if (!fold) { fold = { key: 'fold-' + key, rows: [] }; out.push(fold); }
      fold.rows.push({ r: r, key: key });
    });
    return out.map(function (x) { return x.rows ? { key: x.key, html: foldRow(x) } : x; });
  }

  function foldRow(f) {
    const open = state.open.has(f.key);
    const think = f.rows.filter(function (x) { return x.r.kind === 'think'; }).length;
    const steps = f.rows.length - think;
    const bad = f.rows.filter(function (x) { return x.r.status === 'failed'; }).length;
    const live = f.rows.some(function (x) { return x.r.status === 'running'; });
    const text = [think ? '想了 ' + think + ' 次' : '', steps ? '做了 ' + steps + ' 步' : ''].filter(Boolean).join(' · ') + (bad ? '，' + bad + ' 步没成' : '');
    const last = f.rows[f.rows.length - 1].r;
    return '<div class="chat-fold' + (open ? ' open' : '') + '"><button type="button" class="chat-fold-line" data-open="' + esc(f.key) + '" data-key="open-' + esc(f.key) + '" aria-expanded="' + open + '">' +
      '<span class="chat-caret">' + (open ? '▾' : '▸') + '</span><span>' + esc(text) + '</span>' + (live ? '<span class="chat-dot live"></span><span class="step-status running">进行中</span>' : '') +
      '<time>' + esc(formatClock(last.at)) + '</time></button>' +
      (open ? '<div class="chat-fold-body">' + f.rows.map(function (x) { return processRow(x.r, x.key); }).join('') + '</div>' : '') + '</div>';
  }

  function hint(text) { return '<p class="tier-hint">' + esc(text) + '</p>'; }

  function askNote(d) {
    if (!d || !d.permissions.length) return '';
    return '<div class="task-note"><strong>它在等答复。一般由主窗回答，你也可以直接定。</strong>' + d.permissions.map(function (p) {
      return '<p>' + esc(p.questions.length ? p.questions.map(function (q) { return q.question; }).join('；') : [p.title || p.tool, p.description].filter(Boolean).join('：')) + '</p>';
    }).join('') + '<div class="btn-row">' + button('answer', '我来回答', 'btn-primary') + '</div></div>';
  }

  function promptTab(d) {
    return '<pre class="plain">' + esc(d.prompt) + '</pre>' + (d.promptCut ? hint('太长，只显示前面一部分。') : '') +
      (d.messages.length ? '<h3 class="rel-title">后来补充的话</h3>' + d.messages.map(function (m) {
        return '<div class="step user"><div class="step-head"><strong>' + esc(TIER_TEXT[m.effective] || '') + '</strong><time>' + esc(formatClock(m.at)) + '</time></div><pre class="plain">' + esc(m.text) + '</pre></div>';
      }).join('') : '');
  }

  function resultTab(d) {
    const x = d.result;
    return askNote(d) + (x.detail ? '<div class="task-note"><strong>' + esc(x.reasonLabel || '说明') + '</strong><p>' + esc(x.detail) + '</p></div>' : '') +
      d.refusals.filter(function (r) { return !r.void_reason; }).map(function (r) {
        return '<div class="task-note"><strong>' + (r.scope === 'whole' ? '整项拒绝' : '有一部分拒绝') + '</strong><p>' + esc(r.reason) + '</p></div>';
      }).join('') +
      (x.text ? '<div class="prose">' + window.toProse(x.text, esc) + '</div>' + (x.cut ? hint('太长，只显示前面一部分。') : '') : hint(x.reason ? '它没留下文字。' : '还没有结果。')) +
      (d.runList.length > 1 ? '<h3 class="rel-title">每一轮</h3>' + d.runList.map(function (r) {
        return hint('第 ' + r.n + ' 轮 · ' + formatClock(r.startedAt) + ' 开始 · ' + (r.reasonLabel || '还没结束'));
      }).join('') : '');
  }

  function filesTab(f) {
    if (!f) return hint('正在从过程里找…');
    if (f.error) return notice(f.error);
    return (f.files.length ? '<ul class="file-list">' + f.files.map(function (x) { return '<li><code>' + esc(x.path) + '</code><span>' + x.times + ' 次</span></li>'; }).join('') + '</ul>'
      : hint('过程里没看到它改文件。')) + hint('这里只认得它用改文件工具做的改动，用命令改的看不出来。' + (f.whole ? '' : '过程太长，更早的没算进来。'));
  }

  // After a long task is carried on in a new session, each session's process is looked at on its own.
  function segments(task) {
    const last = (task.handoffs || 0) + 1;
    if (last < 2) return '';
    const now = state.segment || last;
    return '<div class="btn-row segments" role="group" aria-label="看哪一段过程">' + Array.from({ length: last }, function (_, i) {
      const on = i + 1 === now;
      return '<button type="button" class="role-pill' + (on ? ' active' : '') + '" data-segment="' + (i + 1) + '" data-key="segment-' + (i + 1) + '" aria-pressed="' + on + '">第 ' + (i + 1) + ' 段' + (i + 1 === last ? '（最新）' : '') + '</button>';
    }).join('') + '</div>';
  }

  function showSegment(value) {
    const last = (current().handoffs || 0) + 1;
    state.segment = Number(value) === last ? null : Number(value);
    state.rows = null;
    renderBody();
    loadProcess();
  }

  function renderBody() {
    const task = current();
    const body = $('taskBody');
    if (!task || !body) return;
    const top = $('taskTop');
    const list = $('taskRows');
    const tab = tabOf(task);
    if (tab !== 'process') {
      paintList(list, []);
      paint(top, tab === 'files' ? filesTab(state.files) : !state.detail ? hint('正在读取…') : tab === 'prompt' ? promptTab(state.detail) : resultTab(state.detail));
      return;
    }
    const r = state.rows;
    const all = r ? r.older.concat(r.tail) : [];
    const height = body.scrollHeight;
    const from = body.scrollTop;
    const follow = !list.children.length || height - from - body.clientHeight < 60;
    paint(top, askNote(state.detail) + segments(task) + (r && r.error ? notice(r.error) : '') +
      (r && r.hasOlder ? '<button type="button" class="more-btn" data-act="older" data-key="older">看更早的过程</button>' : '') +
      (!r ? hint(task.status.code === 'queued' ? '还在排队，没开始做。' : '正在读取过程…') : !all.length && !r.error ? hint('还没有过程。') : ''));
    paintList(list, processRows(all));
    if (state.prepend) body.scrollTop = from + body.scrollHeight - height;
    else if (follow) body.scrollTop = body.scrollHeight;
    state.prepend = false;
  }

  // ---------- actions ----------
  async function run(name, action) {
    if (state.busy) return;
    state.busy = name;
    renderDetail();
    try {
      await action();
    } catch (err) {
      showToast(err.message || '没做成');
    } finally {
      state.busy = '';
      renderDetail();
      loadDetail();
      load();
    }
  }

  function transfer(what, name) {
    const targets = app.windows().filter(function (w) { return w.session && w.role !== 'child' && w.session !== what.from && w.session !== what.parent; });
    const body = targets.length ? '<div class="form-field"><label class="form-label" for="transferTo">交给</label><select class="form-control" id="transferTo" name="toPane">' +
      targets.map(function (w) { return '<option value="' + esc(w.id) + '">' + esc(w.name + ' · ' + w.workspace + ' · ' + w.client) + '</option>'; }).join('') + '</select></div>' +
      hint('没看过的结果会一起转过去，以后的消息也发给那个窗口。任务照常跑，不受影响。' + (what.from ? '只移交后台任务，旧派活开的子窗不动。' : '')) : '<p>现在没有别的窗口能接。</p>';
    app.dialog('移交给别的窗口', hint(name) + body, targets.length ? {
      label: '移交',
      run: async function (dialog) {
        const done = await apiPost('/api/tasks/transfer', { task: what.task, from: what.from, toPane: $('transferTo').value });
        dialog.close();
        showToast('已移交 ' + done.moved + ' 个任务给「' + done.name + '」');
        load();
      }
    } : null);
  }

  function redoText(task) {
    const r = state.detail && state.detail.result;
    return '后台任务「' + task.name + '」（编号 ' + task.id + '）请换一家 AI 重做。\n' +
      '原来是 ' + task.client + ' 的 ' + task.model + (task.effort ? '（' + task.effort + '）' : '') + ' 做的，现在的状态是「' + task.status.label + '」' + (r && r.detail ? '，原因：' + r.detail : '') + '。\n' +
      (isEnded(task) ? '' : '它还没结束，先停掉它再重做。\n') +
      '先看可用名单和额度，由你挑一家合适的，' + (task.status.code === 'refused' ? '不要再选已经拒绝过的。' : '不要和原来同一家。') +
      '原来填的难度：' + (task.difficultyText || '没填') + '，重派时要写难度。\n' +
      '任务原文照旧，重派时把原任务编号带上，做完后和原来的结果比一下再告诉我。';
  }

  function redo(task) {
    const main = app.windowOf(task.parent);
    app.dialog('换 AI 重做', hint('换谁由主窗来定。把下面这段发给主窗就行，可以先改。') + '<textarea class="form-control" id="redoText" rows="9" aria-label="发给主窗的话">' + esc(redoText(task)) + '</textarea>', {
      label: main ? '复制并跳到主窗' : '复制',
      run: async function (dialog) {
        await copyText($('redoText').value, '已复制，粘贴给主窗就行');
        dialog.close();
        if (main) focusWindow(main.id);
      }
    });
  }

  function takeover(task) {
    const live = !isEnded(task);
    app.dialog('接管到终端', '<p>' + (live ? '开窗时等终端就绪再停后台。只要命令时直接停后台。确认停干净了，再' : '会') + '在终端里接着同一段对话。接管期间后台不会碰它。</p>' +
      '<label class="choice"><input type="radio" name="how" value="open" checked><span><strong>打开一个 Herdr 窗口接着做</strong><small>窗口关掉后自动放回后台</small></span></label>' +
      '<label class="choice"><input type="radio" name="how" value="copy"><span><strong>只给我命令</strong><small>自己开终端，用完回来点「放回后台」</small></span></label>', {
      label: live ? '停掉后台并接管' : '接管',
      run: async function (dialog) {
        const open = dialog.content.querySelector('[name="how"]:checked').value === 'open';
        const done = await apiPost('/api/tasks/takeover', { task: task.id, open: open });
        dialog.close();
        if (open) showToast('正在打开窗口，终端就绪后接管');
        else await copyText(done.line, '后台已停，命令已复制');
        loadDetail();
        load();
      }
    });
  }

  function stop(task) {
    const queued = task.status.code === 'queued';
    app.dialog(queued ? '取消排队' : '停止任务', '<p>' + (queued ? '它还没开始，取消后不会再跑。' : '它会马上停下，已经改的文件留着。之后还能续跑。') + '</p>', {
      label: queued ? '取消它' : '停掉',
      run: async function (dialog) {
        await apiPost('/api/tasks/stop', { task: task.id });
        dialog.close();
        showToast('已停');
        loadDetail();
        load();
      }
    });
  }

  function act(name) {
    if (name === 'close') {
      app.select(null);
      return;
    }
    const task = current();
    if (!task) return;
    const actions = {
      older: function () { loadProcess(true); },
      focus: function () { focusWindow(task.takeover.paneId); },
      'copy-line': function () { copyText(task.takeover.line, '已复制续接命令'); },
      main: function () { focusWindow(app.windowOf(task.parent).id); },
      transfer: function () { transfer({ task: task.id, parent: task.parent }, task.name); },
      redo: function () { redo(task); },
      takeover: function () { takeover(task); },
      collect: function () {
        const notice = task.status.background.notice;
        const detail = state.detail;
        if (detail?.status.background?.notice !== notice || !detail.backgroundNotice) {
          loadDetail();
          return;
        }
        app.dialog('就按这份结果收', '<pre class="plain">' + esc(detail.backgroundNotice) + '</pre><p>收下最后一段回复，停掉后台命令和任务进程，记为做完。</p>', {
          label: '就按这份结果收',
          run: async function (dialog) {
            await apiPost('/api/tasks/collect', { task: task.id, notice });
            dialog.close();
            showToast('已收下');
            loadDetail();
            load();
          }
        });
      },
      stop: function () { stop(task); },
      ack: function () {
        run('ack', async function () {
          const done = await apiPost('/api/tasks/ack', { task: task.id });
          showToast(done.count ? '已收掉' : '没有需要收掉的未读提醒');
        });
      },
      answer: function () { answerHere(task); },
      release: function () {
        run('release', async function () {
          await apiPost('/api/tasks/release', { task: task.id });
          showToast('已放回后台，可以续跑了');
        });
      }
    };
    actions[name]();
  }

  // Kept until it gets through, so pressing send again after a lost reply cannot say it twice.
  let outgoing = null;
  function send(e) {
    e.preventDefault();
    const task = current();
    const input = $('taskText');
    const text = input.value;
    if (!task || state.busy) return;
    const ended = isEnded(task);
    if (!text.trim() && !ended) {
      input.focus();
      return;
    }
    const want = JSON.stringify([task.id, text, state.tier, ended]);
    if (!outgoing || outgoing.want !== want) outgoing = { want: want, requestId: 'console-' + crypto.randomUUID() };
    const body = { task: task.id, text: text.trim() ? text : '', requestId: outgoing.requestId };
    run('say', async function () {
      const done = await (ended ? apiPost('/api/tasks/resume', body) : apiPost('/api/tasks/say', Object.assign({ tier: state.tier }, body)));
      outgoing = null;
      if (input.value === text) input.value = '';
      if (ended) state.tab = null;
      showToast(ended ? '已续跑' : '已送到，实际是「' + (TIER_TEXT[done.effective] || done.label) + '」');
    });
  }

  // ---------- what background tasks put on the to-do page ----------
  function askBody(item) {
    const a = item.ask;
    const look = item.here ? '' : app.todo.button('task', item, '看这个任务');
    if (a.questions.length) {
      return a.questions.map(function (q, i) {
        return '<fieldset class="question" data-question="' + i + '"><legend>' + esc(q.question) + (q.multi ? '（可多选）' : '') + '</legend>' + q.options.map(function (o, j) {
          return '<label class="choice"><input type="' + (q.multi ? 'checkbox' : 'radio') + '" name="q' + i + '-' + esc(item.id) + '" value="' + j + '"><span><strong>' + esc(o.label) + '</strong>' +
            (o.description ? '<small>' + esc(o.description) + '</small>' : '') + '</span></label>';
        }).join('') + '<input class="form-control" type="text" maxlength="4000" data-other aria-label="自己写答案" placeholder="' + (q.options.length ? '都不合适就自己写' : '写下答案') + '"></fieldset>';
      }).join('') + '<p class="impact">答完它会马上照这个接着做，收不回来。不回答的话，它会自己想办法或停下。</p>' +
        '<div class="btn-row">' + app.todo.button('allow', item, '就这么答', 'btn-primary') + app.todo.button('deny', item, '不回答') + look + '</div>';
    }
    return '<p>它想' + (a.tool ? '用「' + esc(a.tool) + '」' : '做下面这一步') + (a.description ? '：' + esc(a.description) : '') + '</p>' + (a.text ? '<pre class="plain boxed">' + esc(a.text) + '</pre>' : '') +
      (a.cut ? '<p class="bad">内容太长，这里没显示完。拿不准就先看任务再定。</p>' : '') +
      '<p class="impact">允许：它马上执行上面这一步，执行了就收不回来。拒绝：这一步不做，它会知道被拒绝，再自己决定怎么继续。</p>' +
      '<div class="btn-row">' + app.todo.button('allow', item, '允许这一步', 'btn-primary') + app.todo.button('deny', item, '拒绝', 'btn-danger-soft') + look + '</div>';
  }

  // label and body draw the card; request says what a button on it does.
  const todoKinds = {
    ask: {
      label: function (item) { return item.ask.questions.length ? '有问题问你' : '要你授权'; },
      body: function (item) { return hint(item.why + (item.parentName ? ' · 主窗「' + item.parentName + '」' : '')) + askBody(item); },
      request: function (action, item, card, error) {
        const body = { task: item.task, id: item.ask && item.ask.id, decision: action };
        if (action === 'allow' && item.ask.questions.length) {
          body.answers = answersOf(card, item.ask.questions, error);
          if (!body.answers) return null;
        }
        return { path: '/api/tasks/permit', body: body, done: action === 'allow' ? '已答复，它接着做了' : '已告诉它不行' };
      }
    },
    note: {
      label: function () { return '主窗转给你'; },
      body: function (item) {
        return '<p>' + esc(item.text) + '</p><p class="impact">有话要说，到任务或主窗里说。点「处理好了」只是把它从这里拿掉。</p><div class="btn-row">' +
          app.todo.button('task', item, '看这个任务', 'btn-primary') + app.todo.button('handled', item, '处理好了') + '</div>';
      },
      request: function (action, item) { return { path: '/api/tasks/handled', body: { id: item.note }, done: '已拿掉' }; }
    },
    paused: {
      label: function () { return '账号暂停'; },
      body: function (item) {
        return '<p>' + esc(item.text) + '</p><p class="impact">先自己打开它试试，能正常用再恢复。恢复后，主窗又能给它派活。</p><div class="btn-row">' + app.todo.button('unpause', item, '恢复派活', 'btn-primary') + '</div>';
      },
      request: function (action, item) { return { path: '/api/tasks/unpause', body: { account: item.account }, done: '已恢复派活' }; }
    },
    backend: {
      label: function () { return '后台报警'; },
      body: function (item) { return '<p>' + esc(item.text) + '</p>'; }
    },
    window: {
      label: function () { return '窗口'; },
      body: function (item) {
        return '<p>' + esc(item.text) + '</p><div class="btn-row">' + (item.pane ? app.todo.button('jump', item, '跳到窗口', 'btn-primary') : '') +
          app.todo.button('dismiss', item, '知道了') + '</div>';
      },
      request: function (action, item) {
        if (action === 'jump') return { path: '/api/focus-window', body: { paneId: item.pane }, done: '已跳到那个窗口' };
        return { path: '/api/notices/dismiss', body: { id: item.notice }, done: '已拿掉' };
      }
    },
    scheduler: {
      label: function () { return '后台报警'; },
      body: function (item) {
        return '<p>' + esc(item.text) + '</p>' + (state.info.startError ? '<p class="bad">' + esc(state.info.startError) + '</p>' : '') +
          '<p class="impact">启动后会逐个核对没做完的任务，不会自己重跑。</p><div class="btn-row">' + startButton() + '</div>';
      }
    }
  };

  function todoClick(e) {
    if (!e.target.closest('[data-start-scheduler]')) return false;
    start();
    return true;
  }

  // A question that is normally the main window's to answer, answered from the task itself.
  function answerHere(task) {
    const d = state.detail;
    if (!d || !d.permissions.length) return;
    const ask = d.permissions[0];
    const item = { id: 'ask:' + ask.id, kind: 'ask', task: task.id, title: task.name, ask: ask, here: true };
    const dialog = app.dialog('回答它', '<div class="todo-card in-dialog">' + askBody(item) + '<div class="form-error" role="alert"></div></div>', null);
    dialog.content.querySelectorAll('[data-todo]').forEach(function (b) {
      b.addEventListener('click', function () {
        app.todo.perform(b, item, function () {
          dialog.close();
          loadDetail();
        });
      });
    });
  }

  function answersOf(card, questions, error) {
    const answers = {};
    for (const box of card.querySelectorAll('.question')) {
      const q = questions[Number(box.getAttribute('data-question'))];
      const picked = Array.from(box.querySelectorAll('input:checked')).map(function (x) { return q.options[Number(x.value)].label; });
      const other = box.querySelector('[data-other]').value.trim();
      if (other && !q.multi) picked.length = 0;
      if (other) picked.push(other);
      if (!picked.length) {
        error.textContent = '「' + q.question + '」还没答。';
        box.querySelector('input').focus();
        return null;
      }
      answers[q.question] = picked.join(', ');
    }
    return answers;
  }

  async function dismissAlert(kind) {
    state.info.alerts = state.info.alerts.filter(function (a) { return a.dismiss !== kind; });
    app.renderList();
    try { await apiPost('/api/tasks/dismissAlert', { kind: kind }); } catch (err) { showToast(err.message); }
  }

  async function ackFrom(from) {
    if (state.busy) return;
    state.busy = 'ack-from:' + from;
    app.renderList();
    renderDetail();
    try {
      const done = await apiPost('/api/tasks/ack', { from: from });
      showToast(done.count ? '已收掉 ' + done.count + ' 条未读提醒' : '没有需要收掉的未读提醒');
    } catch (err) {
      showToast(err.message || '没做成');
    } finally {
      state.busy = '';
      renderDetail();
      loadDetail();
      load();
    }
  }

  async function start() {
    try {
      await apiPost('/api/tasks/start', {});
      state.info.starting = true;
      state.info.startError = '';
      app.renderList();
      app.todo.render();
    } catch (err) {
      showToast(err.message);
    }
  }

  // ---------- events ----------
  const CLICKS = [
    ['data-start-scheduler', start],
    ['data-dismiss-alert', dismissAlert],
    ['data-act', act],
    ['data-more', function (value) { state.more.add(value); app.renderList(); }],
    ['data-transfer-from', function (value) { transfer({ from: value }, '这个窗口的全部后台任务，共 ' + tasksOf(value).length + ' 个'); }],
    ['data-ack-from', ackFrom],
    ['data-tab', showTab],
    ['data-segment', showSegment],
    ['data-tier', function (value) { state.tier = value; renderDetail(); }],
    ['data-open', function (value, _el, e) {
      if (!state.open.delete(value)) state.open.add(value);
      const shown = tabOf(current());
      if (value === 'more') state.tab = null;
      renderDetail();
      if (tabOf(current()) !== shown) loadTab();
    }],
    ['data-task', function (value) { app.select(value); }]
  ];

  function click(e) {
    for (const [name, action] of CLICKS) {
      const el = e.target.closest('[' + name + ']');
      if (!el) continue;
      action(el.getAttribute(name), el, e);
      return true;
    }
    return false;
  }

  function showTab(tab) {
    state.tab = tab;
    renderDetail();
    if (tab !== 'process') $('taskBody').scrollTop = 0;
    loadTab();
  }

  function keydown(e) {
    if (e.target.id === 'taskText' && e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      $('taskCompose').requestSubmit();
      return;
    }
    if (e.target.closest('[data-tab]') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const ids = TABS.map(function (t) { return t[0]; });
      showTab(ids[(ids.indexOf(tabOf(current())) + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length]);
      $('taskTabs').querySelector('[aria-selected="true"]').focus();
    }
  }

  function init() {
    $('view-map').addEventListener('submit', function (e) { if (e.target.id === 'taskCompose') send(e); });
    $('view-map').addEventListener('keydown', keydown);
    load();
    // Progress has no event of its own, so only the open, running task is asked about.
    setInterval(function () {
      const task = current();
      if (!document.hidden && app.page() === 'map' && state.selected && task && tabOf(task) === 'process' && ['running', 'permission'].includes(task.status.code)) loadProcess();
    }, PROCESS_MS);
    setInterval(function () {
      if (document.hidden) return;
      load();
    }, 30000);
  }

  return {
    init: init, load: load, changed: changed, click: click, select: select, renderDetail: renderDetail, todoKinds: todoKinds, todoClick: todoClick,
    banner: banner, limitNote: limitNote, rows: rows, strays: strays, strayGroups: strayGroups, tasksOf: tasksOf, jobs: jobs, visible: visible, isStrayVisible: isStrayVisible,
    paint: paint, mergeRows: mergeRows, bucket: bucket, isEnded: isEnded, processRows: processRows, redoText: redoText,
    tierPicker: tierPicker, state: state
  };
};
