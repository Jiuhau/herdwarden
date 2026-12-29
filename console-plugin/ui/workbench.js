// 工作台页：窗口列表在这里，后台任务在 work.js，单个窗口的详情在 window-detail.js。
'use strict';

(window.HerdrPages = window.HerdrPages || {}).workbench = (function (host) {
  const { esc, highlightText, formatClock, formatFullTime, formatDuration, formatAge, showToast, apiGet, apiPost, copyText } = host;
  const MAP_POLL_MS = 5000;
  const MAP_STALE_MS = 120000;
  const els = { viewMap: host.view('map') };
  const state = {
    get page() { return host.page(); },
    map: {
      raw: null,
      items: [],
      byId: new Map(),
      childrenByMain: new Map(),
      loadError: null,
      errorMessage: '',
      roleFilter: 'all',
      accountFilter: null,
      selectedId: null,
      selectedProject: null,
      search: '',
      expanded: new Set(),
      acctExpanded: new Set(),
      collab: { tells: [], pending: [] },
      sessions: new Map(), lasts: new Map(), contexts: new Map(), accounts: new Map(), models: new Map(), efforts: new Map(), accountsMeta: [],
      liveAt: 0, liveFailed: false,
      loading: false, enterPending: false, enteredAt: 0
    }
  };

  function renderSidebar() { host.renderSidebar(); }
  function renderTopbar() { host.renderTopbar(); }

  // ==================== Workbench tasks ====================
  // 从别的页（模拟器、派活）跳过来：展开它所属主窗的任务列表，选中并滚到那一行
  function selectTask(id) {
    const task = (work.state.tasks || []).find(function (t) { return t.id === id || t.id.indexOf(id) === 0; });
    if (task && (state.map.roleFilter !== 'all' || state.map.accountFilter) && !lists(task)) {
      state.map.roleFilter = 'all';
      state.map.accountFilter = null;
      state.map.acctExpanded.clear();
    }
    const main = task && state.map.items.find(function (x) { return task.parent && x.session === task.parent; });
    if (main) {
      state.map.expanded.add(main.id);
      if (state.map.accountFilter) state.map.acctExpanded.add(main.id);
    }
    if (id) state.map.selectedProject = null;
    work.select(task ? task.id : id);
    renderMapAll();
    setTimeout(function () {
      const row = document.querySelector('[data-task="' + (task ? task.id : id) + '"]');
      if (row && row.scrollIntoView) row.scrollIntoView({ block: 'center' });
    }, 0);
  }

  const work = window.createWorkView({
    esc: esc, highlightText: highlightText, formatClock: formatClock, formatFullTime: formatFullTime, formatDuration: formatDuration,
    showToast: showToast, apiGet: apiGet, apiPost: apiPost, copyText: copyText, focusWindow: function (id) { focusHerdrWindow(id); },
    dialog: host.dialog,
    page: function () { return state.page; },
    windows: function () { return state.map.items; },
    windowOf: function (session) { return state.map.items.find(function (x) { return session && x.session === session; }); },
    windowsLive: function () { return windowsLive(); },
    accountLabel: function (id) {
      const known = host.accounts().find(function (a) { return a.id === id; });
      if (known) return known.label;
      const meta = state.map.accountsMeta.find(function (a) { return a.id === id; });
      return meta ? (meta.command || meta.label || id) : id;
    },
    accountCommand: function (id) { return knownAccountCommand(id); },
    renderList: function () { renderMapAll(); }, renderDrawer: function () { renderPane(); },
    select: selectTask, paint: host.paint, paintList: host.paintList, notice: host.notice, todo: host.todo
  });

  function windowNote(item) {
    const kind = windowKind(item);
    return kind === 'orphan' ? '所属窗口已关闭：' + (item.lastParentName || item.lastParent || '未知') : kind === 'unknown' ? '来源未知' : '';
  }

  function windowMeta(item, opts) {
    return {
      account: knownAccountCommand(item.account) || item.client || '未知',
      model: item.model,
      effort: item.effort,
      workspace: opts && opts.grouped ? '' : item.workspace,
      note: windowNote(item)
    };
  }

  const detail = window.createWindowDetail({
    esc: esc, formatClock: formatClock, paint: work.paint, badge: renderStatusBadge, asksYou: asksYou,
    jobs: function (item) { return work.jobs(item.session); }, kids: function (item) { return state.map.childrenByMain.get(item.id) || []; },
    meta: function (item) { return windowMeta(item); },
    about: function (item) { return [knownAccountCommand(item.account) || item.client || '未知', item.model, item.effort, item.workspace, windowNote(item)].filter(Boolean).join(' · '); },
    windowCollab: windowCollabFor, projectCollab: projectCollabFor, resolveWindow: findLiveWindowBySeat
  });

  function windowsLive() { return Date.now() - state.map.liveAt < 60000; }
  // Before the first live answer nobody knows which window handed out what, or under which account.
  function settled() { return state.map.liveAt > 0 || state.map.liveFailed; }

  // ==================== Window Map View ====================
  function statusKind(s) {
    const v = String(s || '');
    if (v === '运行中') return 'running';
    if (v === '待答复' || v === '等输入' || v === '等你回话') return 'attention';
    if (v === '待取件' || v === '待验收' || v === '待关窗') return 'review';
    if (v === '换窗中') return 'transition';
    if (v === '已停止' || v === '停止待确认' || v === '待核实') return 'danger';
    return 'idle';
  }

  function statusRank(s) {
    const map = {
      '待答复': 0, '等输入': 1, '待取件': 2, '待验收': 3, '待关窗': 4,
      '运行中': 5, '换窗中': 6, '停止待确认': 7, '待核实': 8, '空闲': 9, '已停止': 10
    };
    return map[s] !== undefined ? map[s] : 11;
  }

  function roleLabel(role) {
    switch (role) {
      case 'main': return '主窗';
      case 'child': return '子窗';
      case 'standalone': return '独立';
      case 'orphan': return '待接管';
      case 'unknown': return '待核实';
      default: return role || '未知';
    }
  }

  function renderStatusBadge(status) {
    const s = status || '待核实';
    const kind = statusKind(s);
    const dotCls = kind === 'running' ? 'dot pulse' : 'dot';
    return '<span class="status-pill ' + kind + '"><span class="' + dotCls + '"></span>' + esc(s) + '</span>';
  }

  function renderReport(item) {
    if (!item.pending) return '';
    const time = item.reportedAt ? formatClock(item.reportedAt) + ' ' : '';
    return '<span class="report-note ' + statusKind(item.pending) + '">' +
      '回报 · ' + esc(time + item.pending) + '</span>';
  }

  const GO_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';

  function goButton(item) {
    return '<button type="button" class="go-btn" data-focus-pane="' + esc(item.id) + '" data-key="go-' + esc(item.id) + '" title="跳到窗口" aria-label="跳到窗口">' + GO_ICON + '</button>';
  }

  // 卡片右侧的两个数：多久前说过话、上下文多大。只到分钟，免得列表每次刷新都在跳。放不下时整个收起，不挤名字和标签。
  function renderSide(html) { return '<span class="node-side">' + html + '</span>'; }

  function renderSpoke(item) {
    const at = item.last && item.last.at;
    if (!Number.isFinite(at)) return renderSide('');
    const min = Math.floor((Date.now() - at) / 60000);
    const text = min < 1 ? '刚刚' : min < 60 ? min + '分钟前' : min < 1440 ? Math.floor(min / 60) + '小时前' : Math.floor(min / 1440) + '天前';
    return renderSide('<span title="' + esc('最后回复 ' + formatClock(at)) + '">' + text + '</span>');
  }

  function renderContext(item) {
    const n = item.context;
    if (!n) return renderSide('');
    const text = n < 999500 ? Math.max(1, Math.round(n / 1000)) + 'K' : (n / 1000000).toFixed(1) + 'M';
    return renderSide('<span title="' + esc('上下文 ' + n.toLocaleString('en-US') + ' token') + '">上下文 ' + text + '</span>');
  }

  // It stopped and its last words were a question. A child window asks its main window, not the user.
  function asksYou(item) { return item.role !== 'child' && item.status === '空闲' && Boolean(item.last && item.last.ask); }

  function sameWindowSeat(seat, item) {
    if (!seat || !item) return false;
    if (seat.sessionId && item.session) return seat.sessionId === item.session;
    return Boolean(seat.paneId && seat.paneId === item.id);
  }

  function findLiveWindowBySeat(seat) {
    if (!seat) return null;
    if (seat.sessionId) {
      const bySess = state.map.items.find(function (w) { return w.session === seat.sessionId; });
      if (bySess) return bySess;
    }
    return seat.paneId ? (state.map.byId.get(seat.paneId) || null) : null;
  }

  function allTellEntries() {
    const collab = state.map.collab || {};
    const pending = Array.isArray(collab.pending) ? collab.pending : [];
    const tells = Array.isArray(collab.tells) ? collab.tells : [];
    const list = [];
    for (const p of pending) {
      if (p && typeof p === 'object') list.push(Object.assign({}, p, { state: 'queued' }));
    }
    for (const t of tells) {
      if (t && typeof t === 'object') list.push(Object.assign({}, t, { state: t.state || 'sent' }));
    }
    list.sort(function (a, b) {
      const diff = (Number(b.at) || 0) - (Number(a.at) || 0);
      if (diff !== 0) return diff;
      return (a.state === 'queued' ? 0 : 1) - (b.state === 'queued' ? 0 : 1);
    });
    return list;
  }

  function computeCrossWindowWaits() {
    const tasks = work.state.tasks || [];
    const active = tasks.filter(function (t) { return t && t.status && !work.isEnded(t); });
    const winBySession = new Map();
    for (const w of state.map.items) {
      if (w.session) winBySession.set(w.session, w);
    }
    const waits = [];
    for (const q of active) {
      if (q.status.code !== 'queued' || !q.status.waitingFor) continue;
      const waitName = String(q.status.waitingFor);
      const candidates = active.filter(function (b) { return b.id !== q.id && b.name === waitName; });
      if (!candidates.length) continue;
      candidates.sort(function (a, b) {
        const aRun = a.status.code !== 'queued' ? 0 : 1;
        const bRun = b.status.code !== 'queued' ? 0 : 1;
        if (aRun !== bRun) return aRun - bRun;
        const aDiff = a.parent !== q.parent ? 0 : 1;
        const bDiff = b.parent !== q.parent ? 0 : 1;
        return aDiff - bDiff;
      });
      const blocker = candidates[0];
      if (!blocker || blocker.parent === q.parent) continue;
      const waitingWindow = (q.parent && winBySession.get(q.parent)) || null;
      const blockingWindow = (blocker.parent && winBySession.get(blocker.parent)) || null;
      const qDevs = Array.isArray(q.devices) ? q.devices.filter(Boolean) : [];
      const bDevs = Array.isArray(blocker.devices) ? blocker.devices.filter(Boolean) : [];
      let devices = [];
      if (qDevs.length && bDevs.length) {
        const bLower = new Set(bDevs.map(function (d) { return String(d).toLowerCase(); }));
        const shared = qDevs.filter(function (d) { return bLower.has(String(d).toLowerCase()); });
        devices = shared.length ? shared : Array.from(new Set(qDevs.concat(bDevs)));
      } else {
        devices = Array.from(new Set(qDevs.concat(bDevs)));
      }
      waits.push({
        waitingWindow: waitingWindow,
        waitingWindowName: (waitingWindow && waitingWindow.name) || q.parentName || '已关窗口',
        waitingTask: q,
        blockingWindow: blockingWindow,
        blockingWindowName: (blockingWindow && blockingWindow.name) || blocker.parentName || '已关窗口',
        blockingTask: blocker,
        devices: devices
      });
    }
    return waits;
  }

  function windowCollabFor(item) {
    if (!item) return { waits: [], tells: [] };
    const waits = computeCrossWindowWaits().filter(function (w) {
      return (w.waitingWindow && w.waitingWindow.id === item.id) ||
        (w.blockingWindow && w.blockingWindow.id === item.id) ||
        Boolean(item.session && (w.waitingTask.parent === item.session || w.blockingTask.parent === item.session));
    });
    const tells = allTellEntries().filter(function (e) {
      return sameWindowSeat(e.from, item) || sameWindowSeat(e.to, item);
    });
    return { waits: waits, tells: tells };
  }

  function projectCollabFor(workspace, wsWindows) {
    const list = Array.isArray(wsWindows) ? wsWindows : state.map.items.filter(function (x) { return x.role !== 'child' && x.hasWorkspace && x.workspace === workspace; });
    const waits = computeCrossWindowWaits().filter(function (w) {
      return (w.waitingWindow && w.waitingWindow.workspace === workspace) ||
        (w.blockingWindow && w.blockingWindow.workspace === workspace);
    });
    const tells = allTellEntries().filter(function (e) {
      return e.fromWorkspace === workspace || e.toWorkspace === workspace ||
        list.some(function (w) { return sameWindowSeat(e.from, w) || sameWindowSeat(e.to, w); });
    });
    return { waits: waits, tells: tells };
  }

  function initMapShell() {
    els.viewMap.innerHTML =
      '<div id="taskBanner"></div>' +
      '<div id="mapAlertBox" class="alert-box" role="alert">' +
        '<span id="mapAlertText"></span>' +
        '<button type="button" class="btn btn-sm btn-secondary" id="mapAlertRetryBtn">立即重试</button>' +
      '</div>' +
      '<div class="map-controls">' +
        '<div id="mapFilterPills" class="role-pills" role="group" aria-label="窗口类型筛选"></div>' +
        '<div id="mapAccountPills" class="role-pills account-pills" role="group" aria-label="按账号筛选" style="display:none;"></div>' +
        '<span id="mapMatchHint" class="match-hint" style="display:none;"></span>' +
        '<div class="search-wrap">' +
          '<svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>' +
          '<input id="mapSearchInput" class="search-input" type="text" placeholder="搜索窗口、任务、工作区" autocomplete="off" spellcheck="false">' +
          '<span id="mapSearchKbd" class="search-kbd">/</span>' +
          '<button id="mapSearchClear" class="search-clear" type="button">清空</button>' +
        '</div>' +
      '</div>' +
      '<div id="mapLayout" class="map-layout">' +
        '<div id="mapContentArea"></div>' +
        '<div id="mapDrawerBackdrop" class="drawer-backdrop"></div>' +
        '<aside id="mapInspector" class="inspector" aria-label="详情"></aside>' +
      '</div>';
  }

  function mapEls() {
    return {
      alertBox: document.getElementById('mapAlertBox'),
      alertText: document.getElementById('mapAlertText'),
      searchInput: document.getElementById('mapSearchInput'),
      searchKbd: document.getElementById('mapSearchKbd'),
      searchClear: document.getElementById('mapSearchClear'),
      filterPills: document.getElementById('mapFilterPills'),
      accountPills: document.getElementById('mapAccountPills'),
      banner: document.getElementById('taskBanner'),
      matchHint: document.getElementById('mapMatchHint'),
      layout: document.getElementById('mapLayout'),
      contentArea: document.getElementById('mapContentArea'),
      inspector: document.getElementById('mapInspector'),
      drawerBackdrop: document.getElementById('mapDrawerBackdrop')
    };
  }

  function normalizeMapPayload(payload, fallback, collabArg) {
    const rawItems = Array.isArray(payload && payload.items) ? payload.items : [];
    const items = [];
    const byId = new Map();
    const collab = collabArg || (payload && payload.collab);
    if (collab && typeof collab === 'object') {
      state.map.collab = {
        tells: Array.isArray(collab.tells) ? collab.tells : [],
        pending: Array.isArray(collab.pending) ? collab.pending : []
      };
    }
    // Only a live read names each window's session and account; the cached file does not, so the last ones are kept.
    if (Array.isArray(payload && payload.accounts)) {
      state.map.accountsMeta = payload.accounts;
    }
    if (rawItems.some(function (r) { return r && 'session' in r; })) {
      state.map.sessions = new Map(rawItems.map(function (r) { return [String(r.id), r.session || '']; }));
      state.map.lasts = new Map(rawItems.map(function (r) { return [String(r.id), r.last || null]; }));
      state.map.contexts = new Map(rawItems.map(function (r) { return [String(r.id), Number.isFinite(r.context) ? r.context : null]; }));
      state.map.liveAt = Date.now();
    }
    if (rawItems.some(function (r) { return r && 'account' in r; })) {
      state.map.accounts = new Map(rawItems.map(function (r) { return [String(r.id), r.account ? String(r.account) : '']; }));
    }
    if (rawItems.some(function (r) { return r && 'effort' in r; })) {
      state.map.models = new Map(rawItems.map(function (r) { return [String(r.id), r.model ? String(r.model) : '']; }));
      state.map.efforts = new Map(rawItems.map(function (r) { return [String(r.id), r.effort ? String(r.effort) : '']; }));
    }
    for (const r of rawItems) {
      if (!r || !r.id) continue;
      const legacyPending = !r.activity && ['待答复', '待取件', '待验收', '待关窗'].includes(r.status);
      const item = {
        id: String(r.id),
        session: state.map.sessions.get(String(r.id)) || '',
        last: state.map.lasts.get(String(r.id)) || null,
        context: state.map.contexts.get(String(r.id)) || null,
        account: state.map.accounts.has(String(r.id)) ? state.map.accounts.get(String(r.id)) : undefined,
        hasWorkspace: Boolean(r.workspace && String(r.workspace).trim()),
        workspace: r.workspace && String(r.workspace).trim() ? String(r.workspace).trim() : '未分类工作区',
        client: r.client ? String(r.client) : '',
        name: r.name ? String(r.name) : String(r.id),
        role: r.role ? String(r.role) : 'standalone',
        status: String(r.activity || (legacyPending ? '待核实' : r.status) || '待核实'),
        pending: String(r.pending || (legacyPending ? r.status : '')),
        reportedAt: Number.isFinite(r.reportedAt) ? r.reportedAt : null,
        parent: r.parent ? String(r.parent) : null,
        parentName: r.parentName ? String(r.parentName) : '',
        children: Array.isArray(r.children) ? r.children.map(String) : [],
        model: r.model ? String(r.model) : (state.map.models.get(String(r.id)) || ''),
        effort: r.effort ? String(r.effort) : (state.map.efforts.get(String(r.id)) || ''),
        started: Number.isFinite(r.started) ? r.started : null,
        order: Number.isFinite(r.order) ? r.order : null,
        from: r.from ? String(r.from) : '',
        fromName: r.fromName ? String(r.fromName) : '',
        changed: Boolean(r.changed),
        lastParent: r.lastParent ? String(r.lastParent) : '',
        lastParentName: r.lastParentName ? String(r.lastParentName) : ''
      };
      items.push(item);
      byId.set(item.id, item);
    }

    const childrenByMain = new Map();
    for (const item of items) {
      if (item.role === 'main') childrenByMain.set(item.id, []);
    }
    for (const item of items) {
      if (item.role === 'child' && item.parent && byId.has(item.parent)) {
        if (!childrenByMain.has(item.parent)) childrenByMain.set(item.parent, []);
        const list = childrenByMain.get(item.parent);
        if (!list.includes(item)) list.push(item);
      }
    }
    for (const [mainId, list] of childrenByMain.entries()) {
      const main = byId.get(mainId);
      const order = main && main.children ? main.children : [];
      list.sort(function (a, b) {
        const diff = statusRank(a.pending || a.status) - statusRank(b.pending || b.status);
        if (diff !== 0) return diff;
        const ia = order.indexOf(a.id);
        const ib = order.indexOf(b.id);
        if (ia !== -1 && ib !== -1 && ia !== ib) return ia - ib;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
    }

    state.map.raw = payload;
    state.map.items = items;
    state.map.byId = byId;
    state.map.childrenByMain = childrenByMain;
    state.map.loadError = fallback ? 'cache' : null;
    state.map.errorMessage = '';
    renderSidebar();
    updateMapPill();
    renderMapAll();
  }

  function showMapAlert(msg, isWarn) {
    const m = mapEls();
    if (!m.alertBox) return;
    m.alertText.textContent = msg;
    m.alertBox.className = 'alert-box visible' + (isWarn ? ' warn' : '');
  }

  function hideMapAlert() {
    const m = mapEls();
    if (m.alertBox) m.alertBox.className = 'alert-box';
  }

  // 每秒都会来一次。外壳只认是不是本插件的页，额度、派活两页显示着时得自己让开。
  function setPill(pill) {
    if (host.isActive('map')) host.topbar.set({ pill: pill });
  }

  function beginEnter() {
    state.map.enterPending = true;
    state.map.enteredAt = Date.now();
    if (work.beginEnter) work.beginEnter();
  }

  function isEnterQuiet() {
    return Boolean(state.map.enterPending && Date.now() - state.map.enteredAt <= MAP_STALE_MS);
  }

  function updateMapPill() {
    const raw = state.map.raw;
    const quiet = isEnterQuiet();
    if (!raw) {
      if (state.map.loadError && !quiet) {
        setPill({ text: '数据不可用', tone: 'stale' });
        showMapAlert(state.map.errorMessage || '无法读取窗口关系数据，每 5 秒自动重试。', false);
      } else {
        setPill(null);
        hideMapAlert();
      }
      return;
    }

    const at = Number(raw.at);
    const hasAt = Number.isFinite(at) && at > 0;
    const ageMs = hasAt ? Date.now() - at : Infinity;
    const isStale = !hasAt || ageMs > MAP_STALE_MS;

    if (quiet && (isStale || state.map.loadError)) {
      setPill(null);
      hideMapAlert();
    } else if (isStale) {
      setPill({ text: '数据已过期 · ' + (hasAt ? formatClock(at) + '（' + formatAge(ageMs) + '）' : '时间戳缺失'), tone: 'stale' });
      showMapAlert(
        state.map.loadError
          ? ('刷新失败，显示过期数据（' + formatFullTime(at) + '）。')
          : ('已超过 2 分钟未更新（' + formatFullTime(at) + '），数据可能已过期。'),
        !state.map.loadError
      );
    } else if (state.map.loadError) {
      setPill({ text: '更新于 ' + formatClock(at) + ' · 重试中', tone: 'loading' });
      showMapAlert('刷新失败，显示 ' + formatClock(at) + ' 的缓存。', true);
    } else {
      setPill({ text: '更新于 ' + formatClock(at) + ' · ' + formatAge(ageMs), tone: 'live' });
      hideMapAlert();
    }
  }

  const UNKNOWN_ACCOUNT = '__unknown__';

  function accountKey(account) {
    return account ? String(account) : UNKNOWN_ACCOUNT;
  }

  function matchesAccount(account, filter) {
    if (!filter) return true;
    if (account === undefined) return false;
    return accountKey(account) === filter;
  }

  function knownAccountCommand(id) {
    if (!id || id === UNKNOWN_ACCOUNT) return '';
    const live = state.map.accountsMeta.find(function (a) { return a.id === id; });
    if (live && (live.command || live.label)) return live.command || live.label;
    const reg = host.accounts().find(function (a) { return a.id === id; });
    if (reg) {
      if (reg.command) return reg.command;
      if (reg.label) return reg.label.indexOf(' · ') >= 0 ? reg.label.split(' · ').slice(1).join(' · ') : reg.label;
    }
    return '';
  }

  function accountCommand(id) {
    if (!id || id === UNKNOWN_ACCOUNT) return '未知账号';
    return knownAccountCommand(id) || id;
  }

  // 点下去有卡片可看的账号，按总登记顺序排列；一张都没有的不展示。
  function accountEntries() {
    if (!settled()) return [];
    const keys = new Set();
    for (const item of state.map.items) {
      if (item.account !== undefined) keys.add(accountKey(item.account));
    }
    for (const t of (work.state.tasks || [])) {
      if (!work.isEnded(t)) keys.add(accountKey(t.account));
    }
    const orderSource = state.map.accountsMeta.length
      ? state.map.accountsMeta.map(function (a) { return a.id; })
      : host.accounts().map(function (a) { return a.id; });
    const rank = new Map(orderSource.map(function (id, i) { return [id, i]; }));
    return Array.from(keys, function (key) {
      const cards = cardsFor('all', key, NO_SEARCH);
      const own = cards.windows.filter(function (c) { return c.selfOk; }).length;
      return { id: key, label: accountCommand(key), own: own, others: cards.windows.length - own + cards.groups.length, gone: cards.groups.length,
        count: cards.windows.length + cards.groups.length };
    })
      .filter(function (e) { return e.count > 0; })
      .sort(function (a, b) {
        if (a.id === UNKNOWN_ACCOUNT) return 1;
        if (b.id === UNKNOWN_ACCOUNT) return -1;
        const ra = rank.has(a.id) ? rank.get(a.id) : 1e9;
        const rb = rank.has(b.id) ? rank.get(b.id) : 1e9;
        if (ra !== rb) return ra - rb;
        return a.label.localeCompare(b.label, 'zh-CN');
      });
  }

  function renderAccountPills(entries) {
    return entries.map(function (e) {
      const on = state.map.accountFilter === e.id;
      const parts = '自身窗口 ' + e.own + ' 个，派给该账号的窗口 ' + e.others + ' 个' + (e.gone ? '（含已关窗口 ' + e.gone + ' 个）' : '');
      const tip = e.label + '：' + parts + (on ? '（再次点击取消筛选）' : '');
      return '<button type="button" class="role-pill' + (on ? ' active' : '') + '" data-account-filter="' + esc(e.id) + '" data-key="acct-' + esc(e.id) + '" aria-pressed="' + on + '" title="' + esc(tip) + '"><span>' + esc(e.label) + '</span><span class="pill-num">' + e.count + '</span></button>';
    }).join('');
  }

  function mapMatchesSearch(item, q) {
    if (!q) return true;
    const fields = [
      item.id, item.name, item.workspace, item.client, item.account, knownAccountCommand(item.account),
      item.model, item.effort, item.status, item.pending,
      roleLabel(item.role), item.parent, item.parentName, item.from, item.fromName,
      item.lastParent, item.lastParentName
    ];
    for (const f of fields) {
      if (f && String(f).toLowerCase().includes(q)) return true;
    }
    return false;
  }

  function computeMapVisible() {
    const q = state.map.search.trim().toLowerCase();
    const directMatches = new Set();
    const contextIncluded = new Set();
    for (const item of state.map.items) {
      if (mapMatchesSearch(item, q)) {
        directMatches.add(item.id);
        contextIncluded.add(item.id);
      }
    }
    if (q) {
      for (const id of Array.from(directMatches)) {
        const item = state.map.byId.get(id);
        if (!item) continue;
        if (item.parent && state.map.byId.has(item.parent)) contextIncluded.add(item.parent);
        if (item.role === 'main') {
          for (const kid of (state.map.childrenByMain.get(item.id) || [])) {
            contextIncluded.add(kid.id);
          }
        }
      }
    }
    return { q: q, directMatches: directMatches, contextIncluded: contextIncluded };
  }

  // A window that handed out work is a main window, whatever kind of work it was.
  function heads(item) { return item.role === 'main' || work.tasksOf(item.session).length > 0; }

  function windowKind(item) {
    return item.role === 'orphan' || item.role === 'unknown' ? item.role : item.role === 'child' ? 'child' : heads(item) ? 'main' : 'standalone';
  }

  // One line per window. What it handed out stays folded until asked for.
  function chosen(item) { return !work.state.selected && !state.map.selectedProject && state.map.selectedId === item.id ? ' selected' : ''; }

  function renderWindow(item, visibleKids, q, opts) {
    const acct = (opts && opts.accountFilter) || null;
    const dimmed = Boolean(opts && opts.dimmed);
    const allKids = state.map.childrenByMain.get(item.id) || [];
    const allTasks = work.tasksOf(item.session);
    const kids = acct ? allKids.filter(function (k) { return matchesAccount(k.account, acct); }) : allKids;
    const tasks = acct ? allTasks.filter(function (t) { return !work.isEnded(t) && matchesAccount(t.account, acct); }) : allTasks;
    const total = kids.length + tasks.length;
    const open = Boolean(q) || (acct ? state.map.acctExpanded.has(item.id) : state.map.expanded.has(item.id));
    const running = kids.filter(function (k) { return k.status === '运行中'; }).length +
      tasks.filter(function (t) { return work.bucket(t) === 'running' || work.bucket(t) === 'queued'; }).length;
    const waiting = kids.filter(function (k) { return k.pending || k.status === '等输入'; }).length +
      tasks.filter(function (t) { return work.bucket(t) === 'review'; }).length;
    const ended = Math.max(0, total - running - waiting);
    const detailParts = [
      running ? running + ' 个运行中' : '',
      waiting ? waiting + ' 个待处理' : '',
      ended > 0 ? ended + ' 个已结束' : ''
    ].filter(Boolean).join(' · ');
    const foldTitle = (open ? '收起' : '展开子任务') + (detailParts ? '（' + detailParts + '）' : '');
    const who = knownAccountCommand(item.account) || item.client || '未知';
    const accountChip = window.renderAccountChip(who, { esc: esc, query: q, highlightText: highlightText });
    const chips = window.renderMetaChips({ model: item.model, effort: item.effort }, { esc: esc, query: q, highlightText: highlightText });
    const note = windowNote(item);
    const noteHtml = note ? '<div class="node-note" title="' + esc(note) + '">' + esc(note) + '</div>' : '';
    const nameTitle = item.hasWorkspace ? ' title="' + esc(item.workspace) + '"' : '';
    const foldBtn = total
      ? '<button type="button" class="fold-btn' + (running ? '' : ' icon-only') + '" data-toggle-cluster="' + esc(item.id) + '" aria-expanded="' + open + '" aria-label="' + esc(foldTitle) + '" data-key="fold-' + esc(item.id) + '" title="' + esc(foldTitle) + '">' +
          (running ? '<span class="live-sub">' + running + ' 个运行中</span>' : '') +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></button>'
      : '';
    return '<article class="cluster' + (open ? '' : ' collapsed') + '">' +
      '<div class="main-node' + chosen(item) + (dimmed ? ' context-dim' : '') + '" data-window="' + esc(item.id) + '" data-key="win-' + esc(item.id) + '" tabindex="0">' +
        '<div class="node-head"><div class="node-name"' + nameTitle + '>' + highlightText(item.name, q) + accountChip + '</div>' + renderSpoke(item) + goButton(item) + '</div>' +
        '<div class="node-foot' + (foldBtn ? '' : ' no-fold') + '">' +
          renderStatusBadge(asksYou(item) ? '等你回话' : item.status) + chips + renderReport(item) + renderContext(item) + foldBtn +
        '</div>' + noteHtml + '</div>' +
      (total && open ? '<div class="children-branch"><ul class="tree-list">' + (visibleKids.map(function (kid) { return renderChild(kid, q); }).join('') + work.rows(tasks, q, item.session, acct) ||
        '<li class="tree-item"><div class="child-node none">无匹配的子任务</div></li>') + '</ul></div>' : '') +
    '</article>';
  }

  function renderChild(kid, q) {
    const who = knownAccountCommand(kid.account) || kid.client || '未知';
    const accountChip = window.renderAccountChip(who, { esc: esc, query: q, highlightText: highlightText });
    const chips = window.renderMetaChips({
      role: '子窗',
      model: kid.model,
      effort: kid.effort
    }, { esc: esc, query: q, highlightText: highlightText });
    return '<li class="tree-item">' +
      '<div class="child-node' + chosen(kid) + '" data-window="' + esc(kid.id) + '" data-key="win-' + esc(kid.id) + '" tabindex="0">' +
        '<div class="node-head"><div class="node-name">' + highlightText(kid.name, q) + accountChip + '</div>' + renderSpoke(kid) + goButton(kid) + '</div>' +
        '<div class="node-foot no-fold">' + renderStatusBadge(kid.status) + chips + renderReport(kid) + renderContext(kid) + '</div>' +
      '</div></li>';
  }

  const NO_SEARCH = { q: '' };

  function sessions() { return new Set(state.map.items.map(function (x) { return x.session; })); }

  // The cards one filter lists. The list and every number on the buttons come from here.
  function cardsFor(role, acct, vis) {
    const q = vis.q;
    const windows = state.map.items.filter(function (x) {
      const kind = windowKind(x);
      if (kind === 'child' || (role !== 'all' && kind !== role)) return false;
      const selfOk = matchesAccount(x.account, acct);
      const kids = (state.map.childrenByMain.get(x.id) || []).filter(function (k) { return matchesAccount(k.account, acct); });
      const tasks = work.visible(work.tasksOf(x.session), q, acct);
      if (!q) return selfOk || kids.length > 0 || tasks.length > 0;
      const selfMatch = selfOk && vis.directMatches.has(x.id);
      const kidMatch = kids.some(function (k) { return selfMatch || vis.directMatches.has(k.id); });
      return selfMatch || kidMatch || tasks.length > 0;
    }).map(function (x) { return { item: x, selfOk: matchesAccount(x.account, acct) }; });
    return { windows: windows, groups: role === 'all' && settled() ? work.strayGroups(sessions(), q, acct) : [] };
  }

  function cardCount(role, acct, vis) {
    const cards = cardsFor(role, acct, vis || NO_SEARCH);
    return cards.windows.length + cards.groups.length;
  }

  // Whether the current filter has this task on the list.
  function lists(task) {
    const acct = state.map.accountFilter;
    const cards = cardsFor(state.map.roleFilter, acct, NO_SEARCH);
    return cards.groups.some(function (g) { return g.open.indexOf(task) >= 0; }) ||
      cards.windows.some(function (c) { return work.tasksOf(c.item.session).indexOf(task) >= 0; }) && (!acct || work.visible([task], '', acct).length > 0);
  }

  function renderProjectGroup(ws, groupCards, q, renderCard) {
    const allWsWindows = state.map.items.filter(function (x) { return x.role !== 'child' && x.hasWorkspace && x.workspace === ws; });
    const collab = projectCollabFor(ws, allWsWindows);
    const waitCount = collab.waits.length;
    const tellCount = collab.tells.length;
    const pendingCount = collab.tells.filter(function (t) { return t.state === 'queued'; }).length;
    const active = !work.state.selected && state.map.selectedProject === ws;
    const badges = [
      waitCount ? '<span class="collab-badge wait">' + waitCount + ' 处跨窗等待</span>' : '',
      tellCount ? '<span class="collab-badge tell">互发 ' + tellCount + '</span>' : '',
      pendingCount ? '<span class="collab-badge pending">待投 ' + pendingCount + '</span>' : ''
    ].filter(Boolean).join('');
    return '<section class="project-group" data-workspace="' + esc(ws) + '">' +
      '<button type="button" class="project-group-head' + (active ? ' selected' : '') + '" data-project-group="' + esc(ws) + '" data-key="proj-' + esc(ws) + '" aria-pressed="' + active + '">' +
        '<span class="project-group-title">' + highlightText(ws, q) + '</span>' +
        '<span class="project-group-count">' + groupCards.length + ' 个窗口</span>' +
        (badges ? '<span class="project-group-badges">' + badges + '</span>' : '') +
      '</button>' +
      '<div class="cluster-list">' + groupCards.map(renderCard).join('') + '</div>' +
    '</section>';
  }

  function renderMapTree(vis) {
    const q = vis.q;
    const role = state.map.roleFilter;
    const acct = state.map.accountFilter;
    // A snapshot written before the places were recorded has none: by name then.
    const placed = state.map.items.every(function (x) { return x.order !== null; });
    const shown = cardsFor(role, acct, vis).windows.sort(function (a, b) {
      // A fixed order: rows must not jump around each time a window starts or stops. It is the one in Herdr's sidebar.
      if (placed) return a.item.order - b.item.order;
      return a.item.workspace.localeCompare(b.item.workspace, 'zh-CN') || a.item.name.localeCompare(b.item.name, 'zh-CN');
    });
    const renderCard = function (card, grouped) {
      const x = card.item;
      const own = card.selfOk && vis.directMatches.has(x.id);
      const kids = (state.map.childrenByMain.get(x.id) || []).filter(function (k) {
        return matchesAccount(k.account, acct) && (!q || own || vis.directMatches.has(k.id));
      });
      return renderWindow(x, kids, q, { accountFilter: acct, dimmed: Boolean(acct && !card.selfOk), grouped: Boolean(grouped) });
    };
    const groups = [];
    const byWs = new Map();
    for (const card of shown) {
      const ws = card.item.hasWorkspace ? card.item.workspace : '';
      if (ws && byWs.has(ws)) {
        byWs.get(ws).cards.push(card);
      } else {
        const entry = { ws: ws, cards: [card] };
        groups.push(entry);
        if (ws) byWs.set(ws, entry);
      }
    }
    const html = groups.map(function (g) {
      return g.ws && g.cards.length >= 2
        ? renderProjectGroup(g.ws, g.cards, q, function (card) { return renderCard(card, true); })
        : renderCard(g.cards[0], false);
    }).join('');
    const strays = role === 'all' && settled() ? work.strays(sessions(), windowsLive(), q, acct) : '';
    if (html || strays) return (html ? '<div class="cluster-list">' + html + '</div>' : '') + strays + work.limitNote();
    return (state.map.items.length === 0
      ? '<div class="empty-state"><h3>暂无打开的 AI 窗口</h3><p>打开后自动显示。</p></div>'
      : '<div class="empty-state"><h3>无匹配结果</h3><p>请更换关键词或切换至「全部」。</p></div>') + work.limitNote();
  }

  function wide() { return window.matchMedia('(min-width: 1001px)').matches; }

  // The side pane is never blank: it starts with the window that most wants a look.
  function firstLook() {
    const list = state.map.items.filter(function (x) { return x.role !== 'child'; });
    return list.sort(function (a, b) { return asksYou(b) - asksYou(a) || ((b.last && b.last.at) || 0) - ((a.last && a.last.at) || 0); })[0];
  }

  function renderPane() {
    const m = mapEls();
    if (!m.inspector) return;
    let open = Boolean(work.state.selected) && work.renderDetail();
    if (!open) {
      if (m.inspector.__task) m.inspector.__html = null;
      m.inspector.__task = null;
      if (state.map.selectedProject) {
        const ws = state.map.selectedProject;
        const wsWindows = state.map.items.filter(function (x) { return x.role !== 'child' && x.hasWorkspace && x.workspace === ws; });
        open = wsWindows.length >= 2;
        if (open) detail.renderProject(m.inspector, ws, wsWindows);
        else work.paint(m.inspector, '');
      } else {
        const item = state.map.byId.get(state.map.selectedId);
        open = Boolean(item);
        if (item) detail.render(m.inspector, item);
        else work.paint(m.inspector, '');
      }
    }
    m.inspector.classList.toggle('open', open);
    m.drawerBackdrop.classList.toggle('open', open);
  }

  function renderMapAll() {
    const m = mapEls();
    if (!m.contentArea) return;
    work.paint(m.banner, work.banner());
    renderSidebar();
    const entries = accountEntries();
    if (state.map.accountFilter && state.map.raw && settled() && work.state.loaded &&
        !entries.some(function (e) { return e.id === state.map.accountFilter; })) {
      state.map.accountFilter = null;
      state.map.acctExpanded.clear();
    }
    work.paint(m.filterPills, [['all', '全部'], ['main', '主窗'], ['standalone', '独立窗口']].map(function (f) {
      const on = f[0] === 'all' ? (state.map.roleFilter === 'all' && !state.map.accountFilter) : state.map.roleFilter === f[0];
      const count = f[0] === 'all' || settled() ? cardCount(f[0], null) : '…';
      return '<button type="button" class="role-pill' + (on ? ' active' : '') + '" data-role-filter="' + f[0] + '" data-key="filter-' + f[0] + '" aria-pressed="' + on + '"><span>' + f[1] + '</span><span class="pill-num">' + count + '</span></button>';
    }).join(''));
    if (m.accountPills) {
      m.accountPills.style.display = entries.length ? '' : 'none';
      work.paint(m.accountPills, renderAccountPills(entries));
    }
    if (!state.map.raw) {
      updateMapPill();
      const showError = Boolean(state.map.loadError) && !isEnterQuiet();
      work.paint(m.contentArea, (showError
        ? '<div class="empty-state"><h3>窗口暂时读不到</h3><p>' + esc(state.map.errorMessage || '读到后会自动显示。') + '</p></div>'
        : '') + (state.map.roleFilter === 'all' ? work.strays(new Set(), false, state.map.search.trim().toLowerCase(), state.map.accountFilter) : '') + work.limitNote());
      renderPane();
      return;
    }

    if (state.map.selectedProject) {
      const wsCount = state.map.items.filter(function (x) { return x.role !== 'child' && x.hasWorkspace && x.workspace === state.map.selectedProject; }).length;
      if (wsCount < 2) state.map.selectedProject = null;
    }
    if (!work.state.selected && !state.map.selectedProject && !state.map.byId.has(state.map.selectedId)) {
      const first = wide() ? firstLook() : null;
      state.map.selectedId = first ? first.id : null;
    }
    const vis = computeMapVisible();
    if (vis.q) {
      const hits = cardCount(state.map.roleFilter, state.map.accountFilter, vis);
      m.matchHint.style.display = 'inline-flex';
      m.matchHint.textContent = '命中 ' + hits + ' 个窗口';
    } else {
      m.matchHint.style.display = 'none';
    }

    const scrollTop = m.contentArea.scrollTop;
    work.paint(m.contentArea, renderMapTree(vis));
    if (m.contentArea.scrollTop !== scrollTop) m.contentArea.scrollTop = scrollTop;
    renderPane();
  }

  function updateMapSearchUI() {
    const m = mapEls();
    if (!m.searchInput) return;
    const hasVal = m.searchInput.value.length > 0;
    m.searchClear.classList.toggle('visible', hasVal);
    m.searchKbd.style.display = hasVal ? 'none' : 'inline-block';
  }

  let mapRequest = 0;
  let mapInFlight = false;
  let primed = false; // 启动后的第一次读过没有
  async function fetchWindowMap(manual) {
    const request = ++mapRequest;
    mapInFlight = true;
    // 启动后第一次也读实时的：缓存里没有型号和账号，先画出来等进页面再补齐就会闪一下
    const live = state.page === 'map' || !primed;
    state.map.loading = Boolean(manual);
    if (manual && host.isActive('map')) renderTopbar();
    try {
      const res = await apiGet('/api/window-map' + (live ? '?live=1' : ''));
      if (request !== mapRequest) return;
      if (live) state.map.enterPending = false;
      if (res && res.ok && res.payload) {
        const fallback = live && res.source !== 'live';
        if (fallback) state.map.liveFailed = true;
        const previous = state.map.raw;
        normalizeMapPayload(fallback && previous && previous.at > res.payload.at ? previous : res.payload, fallback, res.collab);
      } else {
        if (live) state.map.liveFailed = true;
        state.map.loadError = (res && res.error) || 'load_failed';
        state.map.errorMessage = (res && res.message) || '无法读取窗口关系数据。';
        updateMapPill();
        renderMapAll();
      }
    } catch (_) {
      if (request !== mapRequest) return;
      if (live) {
        state.map.enterPending = false;
        state.map.liveFailed = true;
      }
      state.map.loadError = 'network';
      state.map.errorMessage = '读取窗口数据失败，稍后自动重试。';
      updateMapPill();
      renderMapAll();
    } finally {
      if (request === mapRequest) {
        mapInFlight = false;
        primed = true;
        state.map.loading = false;
        if (manual && host.isActive('map')) renderTopbar();
      }
    }
  }

  async function focusHerdrWindow(paneId) {
    if (!paneId) return;
    try {
      await apiPost('/api/focus-window', { paneId: paneId });
      showToast('已跳转');
    } catch (err) {
      showToast((err && err.message) ? err.message : '窗口已关闭或无法跳转');
    }
  }

  // ==================== Events ====================
  els.viewMap.addEventListener('click', function (e) {
    if (work.click(e)) return;
    if (e.target.closest('#mapAlertRetryBtn')) {
      fetchWindowMap(true);
      return;
    }
    const filterBtn = e.target.closest('[data-role-filter]');
    if (filterBtn) {
      const next = filterBtn.getAttribute('data-role-filter');
      state.map.roleFilter = state.map.roleFilter === next ? 'all' : next;
      state.map.accountFilter = null;
      state.map.acctExpanded.clear();
      renderMapAll();
      return;
    }
    const acctBtn = e.target.closest('[data-account-filter]');
    if (acctBtn) {
      const next = acctBtn.getAttribute('data-account-filter');
      state.map.accountFilter = state.map.accountFilter === next ? null : next;
      state.map.roleFilter = 'all';
      state.map.acctExpanded.clear();
      renderMapAll();
      return;
    }
    if (e.target.closest('#mapSearchClear')) {
      const m = mapEls();
      m.searchInput.value = '';
      state.map.search = '';
      updateMapSearchUI();
      m.searchInput.focus();
      renderMapAll();
      return;
    }
    const toggleBtn = e.target.closest('[data-toggle-cluster]');
    if (toggleBtn) {
      e.stopPropagation();
      const id = toggleBtn.getAttribute('data-toggle-cluster');
      const set = state.map.accountFilter ? state.map.acctExpanded : state.map.expanded;
      if (!set.delete(id)) set.add(id);
      renderMapAll();
      return;
    }
    const focusBtn = e.target.closest('[data-focus-pane]');
    if (focusBtn) {
      e.stopPropagation();
      focusHerdrWindow(focusBtn.getAttribute('data-focus-pane'));
      return;
    }
    const moreEndedBtn = e.target.closest('[data-detail-more-ended]');
    if (moreEndedBtn) {
      detail.toggleEnded(moreEndedBtn.getAttribute('data-detail-more-ended'));
      renderPane();
      return;
    }
    const moreCollabBtn = e.target.closest('[data-detail-more-collab]');
    if (moreCollabBtn) {
      detail.toggleCollab(moreCollabBtn.getAttribute('data-detail-more-collab'));
      renderPane();
      return;
    }
    const projBtn = e.target.closest('[data-project-group]');
    if (projBtn) {
      work.select(null);
      state.map.selectedId = null;
      state.map.selectedProject = projBtn.getAttribute('data-project-group');
      renderMapAll();
      return;
    }
    const row = e.target.closest('[data-window]');
    if (row) {
      work.select(null);
      state.map.selectedProject = null;
      state.map.selectedId = row.getAttribute('data-window');
      renderMapAll();
      return;
    }
    if (e.target.id === 'mapDrawerBackdrop' || e.target.closest('[data-close-window]')) {
      state.map.selectedId = null;
      state.map.selectedProject = null;
      work.select(null);
      renderMapAll();
      return;
    }
  });

  els.viewMap.addEventListener('keydown', function (e) {
    const rowSelector = '[data-window], .child-node[data-task]';
    if (!e.target.matches(rowSelector) || e.target.tagName === 'BUTTON') return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.target.click();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = Array.from(mapEls().contentArea.querySelectorAll(rowSelector)).filter(function (x) { return x.offsetParent; });
      const next = list[list.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1)];
      e.preventDefault();
      if (next) next.focus();
    }
  });

  els.viewMap.addEventListener('input', function (e) {
    if (e.target.id === 'mapSearchInput') {
      state.map.search = e.target.value;
      updateMapSearchUI();
      renderMapAll();
    }
  });

  function topbar() {
    updateMapPill();
    host.topbar.set({ actions:
      '<button type="button" class="btn btn-secondary' + (state.map.loading ? ' spinning' : '') + '" id="topRefreshMapBtn" title="快捷键 F5">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>' +
          '<span>刷新</span>' +
        '</button>' });
  }

  function refresh() {
    fetchWindowMap(true);
    work.load();
  }

  function escape() {
        const m = mapEls();
        if (m.searchInput && document.activeElement === m.searchInput && m.searchInput.value) {
          m.searchInput.value = '';
          state.map.search = '';
          updateMapSearchUI();
          renderMapAll();
        } else if (work.state.selected) {
          selectTask(null);
        } else if ((state.map.selectedId || state.map.selectedProject) && !wide()) {
          state.map.selectedId = null;
          state.map.selectedProject = null;
          renderMapAll();
        }
  }

  function slash(e) {
    if (e.key === '/' && !/^(TEXTAREA|INPUT|SELECT)$/.test(e.target.tagName) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const m = mapEls();
      if (m.searchInput && document.activeElement !== m.searchInput) {
        e.preventDefault();
        m.searchInput.focus();
        m.searchInput.select();
      }
    }
  }

  const plugin = {
    pages: {
      map: {
        topbar: topbar,
        topbarClick: function (e) { if (e.target.closest('#topRefreshMapBtn')) refresh(); },
        enter: function () { beginEnter(); fetchWindowMap(false); work.load(); },
        refresh: refresh,
        escape: escape,
        key: slash,
        nav: function () {
          const mapCount = cardCount('all', null);
          const hasOrphan = state.map.items.some(function (x) { return x.role === 'orphan' || x.role === 'unknown'; });
          const count = state.map.raw ? mapCount : 0;
          return { alert: hasOrphan, badge: count > 0 || state.map.raw ? count : null };
        }
      }
    },
    // 别的插件跳到某个后台任务时用
    api: { openTask: function (id) { selectTask(id); host.switchPage('map', true); } },
    init: function () {
      initMapShell();
      const kinds = work.todoKinds;
      Object.keys(kinds).forEach(function (kind) { host.todo.kind(kind, kinds[kind]); });
      host.todo.onClick(work.todoClick);
    },
    start: function () {
      if (state.page === 'map') beginEnter();
      fetchWindowMap(false);
      work.init();
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && state.page === 'map') {
          beginEnter();
          fetchWindowMap(false);
        }
      });
      setInterval(function () {
        if (!document.hidden && !mapInFlight) fetchWindowMap(false);
      }, MAP_POLL_MS);
      setInterval(function () { updateMapPill(); }, 1000);
    },
    afterState: function () { if (state.page === 'map') renderMapAll(); },
    onReconnect: function () { work.changed({ all: true, tasks: [] }); },
    onTasks: function (event) { work.changed(event); }
  };
  return plugin;
});
