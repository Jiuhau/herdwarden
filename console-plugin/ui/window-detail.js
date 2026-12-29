// One window at a glance: the work it handed out and its cross-window collaboration activity.
// Also renders the same-project multi-window collaboration view.
'use strict';

// The little markdown AIs write, as safe HTML. Everything is escaped first; only tags made here get in.
window.toProse = function (text, esc) {
  function inline(s) {
    return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  }
  const out = [];
  let list = '', para = [], table = [];
  function flush() {
    if (para.length) out.push('<p>' + para.map(inline).join('<br>') + '</p>');
    if (list) out.push('</' + list + '>');
    if (table.length) {
      out.push('<table>' + table.map(function (cells, i) {
        const tag = i ? 'td' : 'th';
        return '<tr>' + cells.map(function (c) { return '<' + tag + '>' + inline(c) + '</' + tag + '>'; }).join('') + '</tr>';
      }).join('') + '</table>');
    }
    para = [];
    table = [];
    list = '';
  }
  text.split(/(```[\s\S]*?(?:```|$))/).forEach(function (part, i) {
    if (i % 2) {
      flush();
      out.push('<pre>' + esc(part.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '')) + '</pre>');
      return;
    }
    part.split('\n').forEach(function (line) {
      const item = /^(\s*)(?:[-*•]|(\d+)[.、)])\s+(.*)/.exec(line);
      const head = /^#{1,6}\s+(.*)/.exec(line);
      if (!line.trim() || /^\s*(=+.*=+|[-*_]{3,})\s*$/.test(line)) {
        if (!list) flush();
      } else if (head) {
        flush();
        out.push('<h3>' + inline(head[1]) + '</h3>');
      } else if (/^\s*\|.*\|\s*$/.test(line)) {
        if (para.length || list) flush();
        if (!/^[\s|:-]+$/.test(line)) table.push(line.trim().slice(1, -1).split('|').map(function (c) { return c.trim(); }));
      } else if (item) {
        const kind = item[2] ? 'ol' : 'ul';
        const deep = item[1].length > 1 && list;
        if (!deep && list !== kind) {
          flush();
          list = kind;
          out.push('<' + kind + (item[2] && item[2] !== '1' ? ' start="' + item[2] + '"' : '') + '>');
        }
        out.push('<li' + (deep ? ' class="deep"' : '') + '>' + inline(item[3]) + '</li>');
      } else {
        if (list || table.length) flush();
        para.push(line.trim());
      }
    });
  });
  flush();
  return out.join('');
};

// Shorten repetitive provider prefixes for display while callers keep the full name in title.
window.shortModelName = function (model) {
  const full = String(model ?? '');
  return full.replace(/^(?:claude-|anthropic\/|openai\/|google\/)(?=.+)/i, '');
};

// Shared account chip placed right after window/task names.
window.renderAccountChip = function (account, opts) {
  if (!account) return '';
  const escape = (opts && opts.esc) || function (s) {
    return String(s ?? '').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  const hl = opts && opts.highlightText;
  const query = (opts && opts.query) || '';
  const text = hl ? hl(account, query) : escape(account);
  return '<span class="meta-chip account" title="' + escape('账号：' + account) + '">' + text + '</span>';
};

// Shared compact metadata chips for window cards, child windows, background task rows, and detail headers.
window.renderMetaChips = function (info, opts) {
  const src = info || {};
  const escape = (opts && opts.esc) || function (s) {
    return String(s ?? '').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  const hl = opts && opts.highlightText;
  const query = (opts && opts.query) || '';
  const paint = function (text) { return hl ? hl(text, query) : escape(text); };
  const chips = [];
  if (src.role) chips.push('<span class="meta-chip role">' + escape(src.role) + '</span>');
  if (src.account) chips.push(window.renderAccountChip(src.account, { esc: escape, highlightText: hl, query: query }));
  if (src.model) {
    const full = String(src.model);
    const short = window.shortModelName(full);
    chips.push('<span class="meta-chip model" title="' + escape(full) + '">' + paint(short) + '</span>');
  }
  if (src.effort) chips.push('<span class="meta-chip effort" title="' + escape('思考强度：' + src.effort) + '">' + paint(src.effort) + '</span>');
  if (src.workspace) chips.push('<span class="meta-chip project" title="' + escape('项目：' + src.workspace) + '">' + paint(src.workspace) + '</span>');
  if (src.note) chips.push('<span class="meta-chip note" title="' + escape(src.note) + '">' + escape(src.note) + '</span>');
  if (src.time) chips.push('<span class="meta-time">' + escape(src.time) + '</span>');
  return chips.length ? '<span class="meta-chips">' + chips.join('') + '</span>' : '';
};

window.createWindowDetail = function ({ esc, formatClock, paint, badge, asksYou, jobs, kids, about, meta, windowCollab, projectCollab, resolveWindow }) {
  const ENDED_SHOWN = 10;
  const COLLAB_SHOWN = 5;
  const expandedEnded = new Set();
  const expandedCollab = new Set();

  function label(text) { return '<h3 class="talk-label">' + esc(text) + '</h3>'; }

  function winChip(win, fallbackName) {
    const text = (win && win.name) || fallbackName || '未知窗口';
    if (win && win.id) {
      return '<button type="button" class="jump-link collab-win-link" data-window="' + esc(win.id) + '">' + esc(text) + '</button>';
    }
    return '<span class="collab-win-plain">' + esc(text) + '</span>';
  }

  function jobRow(j) {
    return '<button type="button" class="job-row" data-task="' + esc(j.id) + '" title="' + esc(j.name) + '">' + j.html + '</button>';
  }

  function renderWaitRow(w) {
    const devs = Array.isArray(w.devices) && w.devices.length
      ? '<span class="collab-device">' + esc(w.devices.join('、')) + '</span>' : '';
    return '<div class="collab-item collab-wait">' +
      '<div class="collab-wait-line">' +
        winChip(w.waitingWindow, w.waitingWindowName) +
        '<span class="collab-sep">的</span>' +
        '<button type="button" class="jump-link" data-task="' + esc(w.waitingTask.id) + '">' + esc(w.waitingTask.name) + '</button>' +
        '<span class="collab-arrow">在等</span>' +
        winChip(w.blockingWindow, w.blockingWindowName) +
        '<span class="collab-sep">的</span>' +
        '<button type="button" class="jump-link" data-task="' + esc(w.blockingTask.id) + '">' + esc(w.blockingTask.name) + '</button>' +
        devs +
      '</div></div>';
  }

  function renderTellRow(t) {
    const fromLive = resolveWindow ? resolveWindow(t.from) : null;
    const toLive = resolveWindow ? resolveWindow(t.to) : null;
    const fromLabel = (fromLive && fromLive.name) || t.fromName || (t.from && t.from.paneId) || '未知窗口';
    const toLabel = (toLive && toLive.name) || t.toName || (t.to && t.to.paneId) || '未知窗口';
    const queued = t.state === 'queued';
    const badges = (t.urgent ? '<span class="collab-badge urgent">紧急</span>' : '') +
      '<span class="collab-badge ' + (queued ? 'pending' : 'sent') + '">' + (queued ? '待投递' : '已送达') + '</span>';
    const time = t.at ? '<time>' + esc(formatClock(t.at)) + '</time>' : '';
    return '<div class="collab-item collab-tell">' +
      '<div class="collab-tell-head">' +
        '<span class="collab-route">' + winChip(fromLive, fromLabel) + '<span class="collab-arrow">→</span>' + winChip(toLive, toLabel) + '</span>' +
        '<span class="collab-tell-meta">' + badges + time + '</span>' +
      '</div>' +
      '<div class="collab-tell-summary">' + esc(t.summary || '（无摘要）') + '</div>' +
      (queued && t.why ? '<div class="collab-tell-why">' + esc(t.why) + '</div>' : '') +
    '</div>';
  }

  function handedOut(item) {
    const windows = (kids(item) || []).map(function (k) {
      return '<button type="button" class="job-row" data-window="' + esc(k.id) + '">' + badge(k.status) + '<span class="job-name">' + esc(k.name) + '</span></button>';
    });
    const allJobs = jobs(item) || [];
    const active = allJobs.filter(function (j) { return !j.ended; });
    const ended = allJobs.filter(function (j) { return Boolean(j.ended); });
    const total = windows.length + allJobs.length;
    const open = expandedEnded.has(item.id);
    const shownEnded = open ? ended : ended.slice(0, ENDED_SHOWN);
    const hidden = Math.max(0, ended.length - shownEnded.length);
    return '<div class="talk-block first">' +
      label(total ? '派发任务（' + total + '）' : '派发任务') +
      (total
        ? windows.concat(active.map(jobRow), shownEnded.map(jobRow)).join('') +
          (hidden ? '<button type="button" class="more-btn" data-detail-more-ended="' + esc(item.id) + '" data-key="detail-more-ended-' + esc(item.id) + '">展开其余 ' + hidden + ' 个已结束任务</button>' : '')
        : '<p class="tier-hint">暂无派发任务。</p>') +
    '</div>';
  }

  function windowCollabBlock(item) {
    const data = windowCollab ? windowCollab(item) : null;
    const waits = Array.isArray(data && data.waits) ? data.waits : [];
    const tells = Array.isArray(data && data.tells) ? data.tells : [];
    const rows = waits.map(renderWaitRow).concat(tells.map(renderTellRow));
    if (!rows.length) return '';
    const open = expandedCollab.has(item.id);
    const shown = open ? rows : rows.slice(0, COLLAB_SHOWN);
    const hidden = Math.max(0, rows.length - shown.length);
    return '<div class="talk-block">' +
      label('窗口协作动态') +
      '<div class="collab-list">' + shown.join('') + '</div>' +
      (hidden ? '<button type="button" class="more-btn" data-detail-more-collab="' + esc(item.id) + '" data-key="detail-more-collab-' + esc(item.id) + '">展开其余 ' + hidden + ' 条动态</button>' : '') +
    '</div>';
  }

  function accountChipOf(item) {
    if (!meta) return '';
    const info = meta(item);
    return info && info.account ? window.renderAccountChip(info.account, { esc: esc }) : '';
  }

  function renderAbout(item, opts) {
    if (meta) {
      const info = Object.assign({}, meta(item));
      if (opts && opts.hideWorkspace) info.workspace = '';
      if (opts && opts.hideAccount) info.account = '';
      return window.renderMetaChips(info, { esc: esc });
    }
    const text = about ? about(item) : '';
    return text ? '<span class="node-meta">' + esc(text) + '</span>' : '';
  }

  function html(item) {
    return '<header class="talk-head"><div><h2>' + esc(item.name) + accountChipOf(item) + '</h2><div class="talk-meta-row">' + badge(asksYou(item) ? '等你回话' : item.status) + renderAbout(item, { hideAccount: true }) + '</div></div>' +
        '<button type="button" class="btn btn-sm btn-primary" data-focus-pane="' + esc(item.id) + '" data-key="detail-go">跳到窗口</button>' +
        '<button type="button" class="icon-close-btn" data-close-window data-key="detail-close" aria-label="关闭详情">✕</button></header>' +
      '<div class="talk-body" data-scroll="talk-' + esc(item.id) + '">' +
        handedOut(item) + windowCollabBlock(item) +
      '</div>';
  }

  function projectHtml(workspace, windows) {
    const list = Array.isArray(windows) ? windows : [];
    const data = projectCollab ? projectCollab(workspace, list) : null;
    const waits = Array.isArray(data && data.waits) ? data.waits : [];
    const tells = Array.isArray(data && data.tells) ? data.tells : [];
    const winRows = list.map(function (w) {
      return '<button type="button" class="job-row collab-win-row" data-window="' + esc(w.id) + '" title="' + esc(w.name) + '">' +
        '<span class="collab-win-head">' + esc(w.name) + accountChipOf(w) + '</span>' +
        '<span class="collab-win-meta">' + badge(asksYou(w) ? '等你回话' : w.status) + renderAbout(w, { hideWorkspace: true, hideAccount: true }) + '</span>' +
      '</button>';
    }).join('');
    return '<header class="talk-head"><div><h2>' + esc(workspace) + '</h2>' +
        '<span class="role-badge task">同项目协作 · ' + list.length + ' 个窗口</span></div>' +
        '<button type="button" class="icon-close-btn" data-close-window data-key="detail-close" aria-label="关闭详情">✕</button></header>' +
      '<div class="talk-body" data-scroll="proj-' + esc(workspace) + '">' +
        '<div class="talk-block first">' +
          label('项目窗口（' + list.length + '）') +
          (winRows || '<p class="tier-hint">暂无打开的窗口。</p>') +
        '</div>' +
        '<div class="talk-block">' +
          label('谁在等谁') +
          (waits.length ? '<div class="collab-list">' + waits.map(renderWaitRow).join('') + '</div>' : '<p class="tier-hint">暂无跨窗等待。</p>') +
        '</div>' +
        '<div class="talk-block">' +
          label('最近窗口互发') +
          (tells.length ? '<div class="collab-list">' + tells.map(renderTellRow).join('') + '</div>' : '<p class="tier-hint">暂无互发记录。</p>') +
        '</div>' +
      '</div>';
  }

  function render(box, item) {
    paint(box, html(item));
  }

  function renderProject(box, workspace, windows) {
    paint(box, projectHtml(workspace, windows));
  }

  function toggleEnded(id) {
    if (!expandedEnded.delete(id)) expandedEnded.add(id);
  }

  function toggleCollab(id) {
    if (!expandedCollab.delete(id)) expandedCollab.add(id);
  }

  return { render: render, renderProject: renderProject, html: html, projectHtml: projectHtml, toggleEnded: toggleEnded, toggleCollab: toggleCollab };
};
