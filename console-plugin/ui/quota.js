// 额度页。数据来自本插件接口的 /state；订阅核对是另一个插件，它的按钮和核对结果经扩展位拿来，没装就没有那两列。
'use strict';

(window.HerdrPages = window.HerdrPages || {}).quota = (function (host) {
  const { esc, showToast, apiPost, renderAgentIcon } = host;
  const els = { viewStatus: host.view('status') };
  const state = {
    status: { agents: [], providerStatus: [], pending: false, statusText: '正在读取状态…', expanded: new Set(), selectedKey: null }
  };

  // 额度页拖动排序的状态（下面的长按拖动用；重画时要看它）
  const sorting = { timer: null, active: false, group: null, list: null, startY: 0, pointerId: null, dirty: false, justDropped: false };

  function renderSidebar() { host.renderSidebar(); }

  // 核对结果写在到期时间的位置，和核对没成的原因（悬停时看）
  const BILLING_WORDS = { org_managed: '组织管理', not_shown: '平台未提供', login_required: '需网页登录', mismatch: '账号不一致', no_subscription: '不适用' };
  const BILLING_REASONS = {
    browser_disconnected: 'Chrome 自动连接失败，请确认指定登录档的 BrowserSkill 扩展已启用',
    browser_error: '浏览器订阅页读取失败，请核对订阅',
    identity_unavailable: '无法核对客户端与网页账号身份',
    subscription_unavailable: '网页未返回可核对的当前订阅日期'
  };

  function today() {
    const now = new Date();
    const pad = function (n) { return String(n).padStart(2, '0'); };
    return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  }

  // 登录信息里看得出来的套餐和到期时间，补上网页核对到的。登录信息已经说清的（如公司席位），核对没成也不盖掉它。
  // reading 是核对插件还没起来、或还没读回第一次结果，要靠核对才知道的先写「正在读取…」。
  function subscription(agent, record, reading) {
    let plan = agent.plan;
    let billing = agent.billing;
    if (agent.signedIn) {
      if ((agent.tool === 'kimi' || agent.tool === 'codex') && record.plan) {
        plan = agent.tool === 'codex' ? record.plan.replace(/^ChatGPT /, '') : record.plan;
      }
      if (plan === '—') plan = reading ? '正在读取…' : record.status === 'no_subscription' ? '无订阅' : '暂不可获取';
      if (billing === '—') billing = reading ? '正在读取…' : BILLING_WORDS[record.status] || '暂不可获取';
    }
    // 核对过的到期日不受这次登录或额度读取失败影响
    if (record.periodEnd) billing = record.periodEnd;
    const isDate = /^\d{4}-\d{2}-\d{2}$/.test(billing);
    const overdue = isDate && billing < today();
    return { plan: plan, planMuted: ['—', '无订阅', '暂不可获取', '正在读取…'].includes(plan), billing: billing, isDate: isDate, overdue: overdue,
      note: overdue ? '已过期或已续费，待刷新' : BILLING_REASONS[record.reason] || billing };
  }

  function subscriptionCells(agent, record, reading) {
    const sub = subscription(agent, record, reading);
    return '<div class="plan-cell">' + (sub.planMuted
        ? '<span class="plan-muted">' + esc(sub.plan) + '</span>'
        : '<span class="plan-badge" title="' + esc(sub.plan) + '">' + esc(sub.plan) + '</span>') + '</div>' +
      '<div class="billing-cell">' +
        '<span class="billing-text' + (sub.isDate ? ' is-date' : '') + '" title="' + esc(sub.note) + '">' + esc(sub.billing) + '</span>' +
        (sub.overdue ? '<span class="billing-warning" title="已过期或已续费，待刷新">待核对</span>' : '') +
      '</div>';
  }

  function authPillClass(auth) {
    if (auth === '已登录') return 'ok';
    if (auth === '未登录') return 'out';
    return 'warn';
  }
  function safeHttpsUrl(url) {
    return typeof url === 'string' && /^https:\/\//i.test(url) ? url : '';
  }

  function statusLevelClass(level) {
    if (level === 'ok') return 'ok';
    if (level === 'degraded') return 'degraded';
    if (level === 'outage') return 'outage';
    return 'unknown';
  }

  function isProviderIncident(item) {
    return Boolean(item && (item.level === 'degraded' || item.level === 'outage'));
  }

  function providerIncidentText(item) {
    return item.level === 'outage' ? '官方服务中断' : '官方服务部分故障';
  }

  function statusTitle(item) {
    const text = isProviderIncident(item) ? providerIncidentText(item) : item.text;
    const parts = [item.label + '：' + text];
    if (item.description) parts.push(item.description);
    if (typeof item.checkedAt === 'number' && host.formatClock) parts.push('检查于 ' + host.formatClock(item.checkedAt));
    return parts.join(' · ');
  }

  function renderProviderStatusBar() {
    const incidents = (state.status.providerStatus || []).filter(isProviderIncident);
    if (!incidents.length) return '';
    const chips = incidents.map(function (item) {
      const cls = statusLevelClass(item.level);
      const title = statusTitle(item);
      const inner = '<span class="provider-dot ' + cls + '" aria-hidden="true"></span>' +
        '<span class="provider-name">' + esc(item.label) + '</span>' +
        '<span class="provider-text">' + esc(providerIncidentText(item)) + '</span>';
      const url = safeHttpsUrl(item.pageUrl);
      return url
        ? '<a class="provider-chip ' + cls + '" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(title) + '">' + inner + '</a>'
        : '<span class="provider-chip ' + cls + '" title="' + esc(title) + '">' + inner + '</span>';
    }).join('');
    return '<div class="provider-status-bar" aria-label="官方服务异常">' + chips + '</div>';
  }

  // 额度条下面那一行：和上面各行同一套列，左边是标签，内容从百分比那一列起
  function renderQuotaLine(label, html, title) {
    return '<div class="quota-cycle-row quota-line" title="' + esc(title) + '">' +
      '<span class="quota-label">' + esc(label) + '</span><span class="quota-line-text">' + html + '</span></div>';
  }

  // 重置前不够用才写，够用不占地方
  function renderForecast(cycles) {
    const short = cycles.filter(function (c) { return c.forecastText && (c.forecastTone === 'warn' || c.forecastTone === 'danger'); });
    if (!short.length) return '';
    // 两段都不够时一行放不下，前一段只写时间
    const text = short.map(function (c, i) {
      return '<span class="' + c.forecastTone + '">' + esc(c.label + (short.length > 1 ? ' ' : '额度 ') + (i < short.length - 1 ? c.forecastShort : c.forecastText)) + '</span>';
    }).join('，');
    return renderQuotaLine('预计', text, short.map(function (c) { return c.label + '：' + (c.forecastTitle || c.forecastText); }).join('\n'));
  }

  function renderQuotaNote(agent) {
    const note = agent.quotaNote;
    if (!note) return '';
    const last = agent.quota && agent.quota.kind === 'cycles' ? /^上次 (.+)$/.exec(note) : null;
    return last ? renderQuotaLine('上次', esc(last[1]), note) : '<div class="quota-note" title="' + esc(note) + '">' + esc(note) + '</div>';
  }

  function renderQuotaBlock(quota) {
    if (!quota) return '<div class="quota-msg">暂不可获取</div>';
    if (quota.kind === 'verify') {
      return '<button type="button" class="verify-link" data-verify-account="' + esc(quota.account) + '">' + esc(quota.label) + '</button>';
    }
    if (quota.kind === 'exhausted') {
      return '<div class="quota-exhausted">' + esc(quota.text) + '</div>';
    }
    if (quota.kind === 'message') {
      return '<div class="quota-msg">' + esc(quota.text) + '</div>';
    }
    const rows = (quota.cycles || []).map(function (c) {
      const hasBar = typeof c.percentValue === 'number';
      const fillCls = c.severity === 'danger' ? 'danger' : c.severity === 'warn' ? 'warn' : '';
      const pct = hasBar ? Math.max(0, Math.min(100, c.percentValue)) : 0;
      const forecastTitle = c.forecastTitle || '';
      const rowTitle = forecastTitle ? ' title="' + esc(forecastTitle) + '"' : '';
      const resetHtml = c.resetText
        ? '<span class="quota-reset"' + (forecastTitle ? '' : ' title="' + esc(c.resetText) + '"') + '>' + esc(c.resetText) + '</span>'
        : '';
      return '<div class="quota-cycle-row"' + rowTitle + '>' +
        '<span class="quota-label">' + esc(c.label) + '</span>' +
        '<span class="quota-pct' + (hasBar ? '' : ' muted') + '">' + esc(c.percentText) + '</span>' +
        '<div class="quota-track' + (hasBar ? '' : ' empty') + '">' +
          (hasBar && pct > 0 ? '<div class="quota-fill ' + fillCls + '" style="width:' + pct + '%"></div>' : '') +
        '</div>' +
        '<div class="quota-reset-wrap">' + resetHtml + '</div>' +
      '</div>';
    }).join('');
    return '<div class="quota-cycles">' + rows + renderForecast(quota.cycles || []) + '</div>';
  }

  function renderStatusView() {
    // 正在拖动排序时不重画，松手后再画，免得卡片被新数据顶回原位
    if (sorting.active) { sorting.dirty = true; return; }
    const agents = state.status.agents || [];
    // 每家核对插件返回一个对象，键是账号编号。中控台还在等它启动、或它说还没读回第一次结果时，两列照画；放弃启动了就和没装一样。
    const checked = host.extensions.all('subscriptions');
    const records = Object.assign({}, ...checked);
    const loading = host.extensions.all('subscriptionsLoaded').includes(false);
    const billing = checked.length > 0 || loading || host.extensions.waiting();
    const narrow = billing ? '' : ' no-billing';
    let rowsHtml = '';
    for (const agent of agents) {
      const isExpanded = agent.hasShared && state.status.expanded.has(agent.key);
      const isSelected = state.status.selectedKey === agent.key;
      const cardCls = [
        'agent-card',
        agent.hasShared ? 'clickable' : '',
        isSelected ? 'selected' : '',
        isExpanded ? 'expanded' : ''
      ].filter(Boolean).join(' ');

      const labelHtml = agent.label ? '<span class="agent-account" title="' + esc(agent.label) + '">' + esc(agent.label) + '</span>' : '';
      const serviceDotHtml = isProviderIncident(agent.providerStatus)
        ? '<span class="provider-dot ' + statusLevelClass(agent.providerStatus.level) + '" title="' + esc(statusTitle(agent.providerStatus)) + '"></span>'
        : '';
      const subHtml = agent.hasShared
        ? '<div class="agent-sub"><span>Gemini</span><span class="agent-chevron"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></span></div>'
        : agent.subLabel
          ? '<div class="agent-sub"><span title="' + esc(agent.subLabel) + '">' + esc(agent.subLabel) + '</span></div>'
          : '';

      const agyAttrs = agent.hasShared
        ? ' role="button" tabindex="0" aria-expanded="' + isExpanded + '"'
        : '';

      rowsHtml += '<div class="agent-group">' +
        '<div class="' + cardCls + '" data-agent-key="' + esc(agent.key) + '"' + agyAttrs + '>' +
          '<div class="agent-identity">' +
            renderAgentIcon(agent) +
            '<div class="agent-name-wrap">' +
              '<div class="agent-name-row"><span class="agent-name" title="' + esc(agent.name) + '">' + esc(agent.name) + '</span>' + labelHtml + serviceDotHtml + '</div>' +
              subHtml +
            '</div>' +
          '</div>' +
          '<div class="auth-cell">' +
            '<span class="auth-pill ' + authPillClass(agent.auth) + '"><span class="dot"></span>' + esc(agent.auth) + '</span>' +
            (agent.authNote ? '<span class="auth-note" title="' + esc(agent.authNote) + '">' + esc(agent.authNote) + '</span>' : '') +
            (agent.refreshing ? '<span class="refresh-badge" title="正在刷新…">正在刷新…</span>' : '') +
          '</div>' +
          '<div class="quota-cell">' + renderQuotaBlock(agent.quota) +
            renderQuotaNote(agent) + '</div>' +
          (billing ? subscriptionCells(agent, records[agent.account] || {}, loading || !checked.length) : '') +
        '</div>' +
        (isExpanded
          ? '<div class="agent-shared-row" data-shared-key="' + esc(agent.key) + '">' +
              '<div class="shared-label">' + esc(agent.sharedLabel) + '</div>' +
              '<div class="quota-cell">' + renderQuotaBlock(agent.sharedQuota) + '</div>' +
              (billing ? '<div></div><div></div>' : '') +
            '</div>'
          : '') +
      '</div>';
    }

    const scroller = host.scroller();
    const scrollTop = scroller.scrollTop;
    els.viewStatus.innerHTML =
      renderProviderStatusBar() +
      '<div class="status-table-head' + narrow + '">' +
        '<span>Agent</span><span>登录</span><span>剩余额度</span>' + (billing ? '<span>订阅</span><span>到期时间</span>' : '') +
      '</div>' +
      '<div class="agent-list' + narrow + '">' + rowsHtml + '</div>';
    if (host.isActive('status') && scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop;
  }

  // 平时不显示小标签，只在手动刷新排上了、或读不到时露出来
  function statusPill() {
    const text = state.status.statusText || '尚未刷新';
    const tone = state.status.pending ? 'loading' : text.includes('暂不可用') ? 'stale' : text.includes('已检查') ? 'live' : '';
    return text.includes('已排上') || tone === 'stale' ? { text: text, tone: tone } : null;
  }

  function renderTopbar() {
    host.topbar.set({ pill: statusPill(), actions:
        '<button type="button" class="btn btn-secondary' + (state.status.pending ? ' spinning' : '') + '" id="topRefreshStatusBtn" title="快捷键 F5">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>' +
          '<span>刷新</span>' +
        '</button>' +
        host.extensions.join('topbarButtons') +
        (host.canAddAgent()
          ? '<button type="button" class="btn btn-primary" id="topAddAgentBtn">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>' +
              '<span>添加 Agent</span>' +
            '</button>'
          : '') });
  }

  function refresh() { apiPost('/api/refresh', { fresh: true }).catch(function () {}); }

  // ==================== 额度页长按拖动排序 ====================
  // 按住一张卡片约 0.35 秒后可上下拖动，松手保存，顺序记在本机设置里。

  function cancelLongPress() {
    if (sorting.timer) { clearTimeout(sorting.timer); sorting.timer = null; }
  }

  els.viewStatus.addEventListener('pointerdown', function (e) {
    if (e.button !== 0 || e.target.closest('button,a,[data-verify-account]')) return;
    const card = e.target.closest('.agent-card[data-agent-key]');
    if (!card) return;
    sorting.startY = e.clientY;
    sorting.startX = e.clientX;
    sorting.pointerId = e.pointerId;
    cancelLongPress();
    sorting.timer = setTimeout(function () {
      sorting.timer = null;
      sorting.active = true;
      sorting.group = card.closest('.agent-group');
      sorting.list = card.closest('.agent-list');
      sorting.group.classList.add('sorting');
      sorting.list.classList.add('is-sorting');
      try { els.viewStatus.setPointerCapture(sorting.pointerId); } catch (err) { /* pointer already gone */ }
    }, 350);
  });

  els.viewStatus.addEventListener('pointermove', function (e) {
    if (sorting.timer && (Math.abs(e.clientY - sorting.startY) > 6 || Math.abs(e.clientX - sorting.startX) > 6)) cancelLongPress();
    if (!sorting.active) return;
    e.preventDefault();
    const groups = Array.from(sorting.list.children).filter(function (g) { return g !== sorting.group; });
    let before = null;
    for (const g of groups) {
      const r = g.getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { before = g; break; }
    }
    if (before !== sorting.group.nextElementSibling || (!before && sorting.list.lastElementChild !== sorting.group)) {
      sorting.list.insertBefore(sorting.group, before);
    }
    // 拖到边上时顺手滚动
    const scroller = host.scroller();
    const box = scroller.getBoundingClientRect();
    if (e.clientY < box.top + 40) scroller.scrollTop -= 12;
    else if (e.clientY > box.bottom - 40) scroller.scrollTop += 12;
  });

  function finishSorting() {
    cancelLongPress();
    if (!sorting.active) return;
    sorting.active = false;
    sorting.group.classList.remove('sorting');
    sorting.list.classList.remove('is-sorting');
    const keys = Array.from(sorting.list.querySelectorAll('.agent-card[data-agent-key]')).map(function (c) { return c.getAttribute('data-agent-key'); });
    sorting.group = sorting.list = null;
    sorting.justDropped = true;
    setTimeout(function () { sorting.justDropped = false; }, 0);
    const rank = new Map(keys.map(function (k, i) { return [k, i]; }));
    state.status.agents = state.status.agents.slice().sort(function (a, b) { return (rank.has(a.key) ? rank.get(a.key) : 1e9) - (rank.has(b.key) ? rank.get(b.key) : 1e9); });
    sorting.dirty = false;
    renderStatusView();
    apiPost('/api/order', { order: keys }).catch(function () { showToast('排序保存失败，下次打开将恢复原顺序。'); });
  }

  els.viewStatus.addEventListener('pointerup', finishSorting);
  els.viewStatus.addEventListener('pointercancel', finishSorting);
  els.viewStatus.addEventListener('contextmenu', function (e) { if (sorting.active || sorting.timer) e.preventDefault(); });

  els.viewStatus.addEventListener('click', function (e) {
    if (sorting.justDropped) return; // 拖完松手不算点击
    const verifyBtn = e.target.closest('[data-verify-account]');
    if (verifyBtn) {
      e.stopPropagation();
      const account = verifyBtn.getAttribute('data-verify-account');
      apiPost('/api/open-verification', { account: account }).then(function (res) {
        if (res && res.message) showToast(res.message);
      }).catch(function () {
        showToast('无法打开默认浏览器');
      });
      return;
    }

    const card = e.target.closest('[data-agent-key]');
    if (card) {
      const key = card.getAttribute('data-agent-key');
      const agent = state.status.agents.find(function (a) { return a.key === key; });
      if (!agent) return;
      state.status.selectedKey = key;
      if (agent.hasShared) {
        if (state.status.expanded.has(key)) state.status.expanded.delete(key);
        else state.status.expanded.add(key);
      }
      renderStatusView();
    }
  });

  els.viewStatus.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('[data-agent-key]');
    if (!card) return;
    const key = card.getAttribute('data-agent-key');
    const agent = state.status.agents.find(function (a) { return a.key === key; });
    if (agent && agent.hasShared) {
      e.preventDefault();
      state.status.selectedKey = key;
      if (state.status.expanded.has(key)) state.status.expanded.delete(key);
      else state.status.expanded.add(key);
      renderStatusView();
    }
  });

  const TODO = {
    login: {
      label: function () { return '需登录'; },
      body: function (item) {
        return '<p>' + (item.command ? '在命令行窗口运行 <code>' + esc(item.command) + '</code> 完成登录，' : '登录后') + '再到「额度」页点击「刷新」。</p><p class="impact">' + esc(item.text) + '</p>' +
          (item.command ? '<div class="btn-row">' + host.todo.button('copy', item, '复制命令') + '</div>' : '');
      }
    },
    quota: {
      label: function () { return '额度已用尽'; },
      body: function (item) {
        return '<p>' + esc(item.text) + '</p>' + (item.resetsAt ? '<p>最早恢复时间：' + esc(host.formatFullTime(item.resetsAt)) + '</p>' : '');
      }
    }
  };
  Object.keys(TODO).forEach(function (kind) { host.todo.kind(kind, TODO[kind]); });

  const plugin = {
    pages: {
      status: {
        topbar: renderTopbar,
        topbarClick: function (e) {
          if (e.target.closest('#topAddAgentBtn')) {
            host.addAgent.open();
          } else if (e.target.closest('#topRefreshStatusBtn')) {
            refresh();
          } else {
            host.extensions.some('topbarClick', e);
          }
        },
        refresh: refresh,
        // 核对插件有了新结果、起来了，或者中控台不再等它启动
        extensionsChanged: renderStatusView,
        nav: function () { const count = state.status.agents.length; return { badge: count > 0 ? count : null }; }
      }
    },
    onState: function (payload) {
      state.status.agents = Array.isArray(payload.agents) ? payload.agents : [];
      state.status.providerStatus = Array.isArray(payload.providerStatus) ? payload.providerStatus : [];
      state.status.pending = Boolean(payload.pending);
      state.status.statusText = payload.statusText || '';
      if (state.status.selectedKey && !state.status.agents.some(function (a) { return a.key === state.status.selectedKey; })) {
        state.status.selectedKey = null;
      }
    },
    afterState: function () {
      renderStatusView();
      if (host.isActive('status')) renderTopbar();
    }
  };
  return plugin;
});
