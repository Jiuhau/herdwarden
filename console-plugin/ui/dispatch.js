// Dispatch page: how work is handed out, in the order it happens. Switching an account's permission goes through the registry's own command.
'use strict';

window.createDispatchView = function ({ esc, formatClock, showToast, apiGet, apiPost, renderAgentIcon, topbar, isActive, openTask, askSchedule, askPrompt, board, scroller }) {
  const $ = function (id) { return document.getElementById(id); };
  const view = $('view-dispatch');
  const PERMISSION = [['auto', '自动', 'AI 可自行选择'], ['named', '点名才用', '用户指定，或主窗单独设置看板授权'], ['off', '停用', '不派发']];
  const GRADES = ['攻坚', '日常', '快手', '没定档'];
  const SLOW_MS = 3000;
  const CATEGORIES = { dev: '开发', docs: '文档', reverse: '逆向', ui: '界面', memory: '内存', emulator: '模拟器', general: '一般', check: '检查', research: '调研', test: '测试', review: '审查', ops: '运维', bugfix: '修问题', frontend: '前端', routine: '日常', window: '窗口里直接聊' };
  const VENDORS = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', kimi: 'Kimi' };
  const RECENT_SHOWN = 6;
  const UNKNOWN = '没记模型'; // how old work without a recorded model was imported
  const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const SMALL = 5; // fewer judged than this is a small sample; keep in step with scheduler/lib/outcomes.mjs
  const OTHERS = [['unclearTask', '任务没写清'], ['external', '外部原因'], ['userChange', '用户改了要求'], ['unspecified', '未说明']];
  const LEVELS = [['hard', '难'], ['normal', '普通'], ['easy', '简单'], [null, '没填']];
  const BY_DIFFICULTY = 'outcome-by-difficulty'; // kept with the open rows: which way the table is split
  const COUNTS = ['dispatched', 'judged', 'pending', 'firstPass', 'reworked', 'failed', 'rounds', 'ability', 'abilityInferred', 'inferred'].concat(OTHERS.map(function (o) { return o[0]; }));
  const state = { data: null, dispatchError: '', jobs: null, wake: null, ready: false, slow: false, loading: false, reloadAgain: false, loadPromise: null, saving: false, busy: false, open: new Set() };
  let slowTimer = null;
  let lastTopbarKey = null;

  function section(title, note, body, part) {
    return '<section class="dispatch-section"' + (part ? ' data-part="' + part + '"' : '') + '><h2>' + title + '</h2>' + (note ? '<p class="dispatch-note">' + note + '</p>' : '') + body + '</section>';
  }

  // 三步一眼看完：每步一句话，把关规则缩成短句。规则要和 src/selection.mjs 对得上。
  // 难度那一段整张来自接口（管家 src/difficulty.mjs），这里只排版。
  function steps(d) {
    const rules = [
      '停用账号不派发',
      '「点名才用」须附用户原话，或加入主窗专属看板。全局看板无效',
      '额度低于 1% 不派发',
      '任一周期剩余不足 10% 时先跳过。两小时内重置仍可派，标注中途用尽风险。预计重置前用不完的周额度优先使用',
      d.skipOverride,
      '额度未知或过期时排最后，标注原因及上次读数。重置前仍按旧读数限制低额度或已用尽的账号',
      '难度、AI、模型、档位、理由缺一退回',
      '难度与型号明显不匹配时退回，见「难度和型号」',
      '已配置看板的类别，派给看板外、不满足条件或前面步骤仍可用时退回并提示建议账号；用户当次点名除外，账号已满仍须排队',
      '同目录或同模拟器的任务排队执行',
      '本步账号均达任务上限时进入下一步。所有合适账号都满时排队，先空出的先接',
      '后台任务不能再派活',
      '自定义时段按北京时间生效，见下表'
    ].filter(Boolean);
    function card(n, title, body) {
      return '<div class="flow-step"><div class="flow-head"><span class="flow-num">' + n + '</span><strong>' + title + '</strong></div>' + body + '</div>';
    }
    return '<section class="dispatch-section" data-part="steps"><details class="dispatch-steps" data-fold="steps"' + (state.open.has('steps') ? ' open' : '') + '><summary><h2>一个活派给谁</h2></summary>' +
      '<p class="dispatch-note">仅作说明，不发送给 AI。</p>' +
      '<div class="dispatch-flow">' +
        card(1, 'AI 选', '<p>主窗按提示词评估难度，再照看板选定账号、模型、档位并填写理由；用户当次点名时按指定执行。</p>') +
        card(2, '程序把关', '<p class="flow-sub">不合格就退回重选</p><ul>' + rules.map(function (r) { return '<li>' + esc(r) + '</li>'; }).join('') + '</ul>') +
        card(3, '程序挑号', '<p>按看板逐步匹配，前一步无人可用才进入下一步。并行步骤优先快重置且用不完的账号，其余按剩余额度多、运行中任务少分配，额度未知排最后；未配置类别按默认分工。</p>') +
      '</div>' + difficultyNote(d.difficulty) + '</details></section>';
  }

  function difficultyNote(x) {
    if (!x) return '';
    const note = function (text) { return '<p class="dispatch-note">' + text + '</p>'; };
    return '<div class="flow-step dispatch-difficulty"><strong>难度和型号</strong><ul>' + x.levels.map(function (l) {
      return '<li><b>' + esc(l.name) + '</b>' + (l.what ? '（' + esc(l.what) + '）' : '') + '：能用' + esc(l.allowed.join('；')) + '。其余退回。</li>';
    }).join('') + '</ul>' + x.notes.map(function (n) { return note(esc(n)); }).join('') +
      note('退回提示：' + esc(x.refused) + '。') +
      (x.override ? note('用户当次点名放行：' + esc(x.override) + '。') : '') + '</div>';
  }

  // What applies right now; with custom hours the scheduler works it out.
  function modeOf(a) { return a.schedule ? a.mode : a.dispatch; }

  function nowParts(a) {
    const mode = a.mode || modeOf(a); // the list's permission also covers accounts held back until you agree
    const hint = a.available && a.hint || {};
    let kind = 'ok', mainText = '可派活', main = '<span class="good">可派活</span>';
    if (mode === 'off' || !a.canDispatch) {
      kind = 'off'; mainText = '派活停用'; main = '<span class="muted">派活停用</span>';
    } else if (a.available === null) {
      kind = 'unknown'; mainText = '暂无法确认'; main = '<span class="muted">暂无法确认</span>';
    } else if (!a.available) {
      kind = 'blocked'; mainText = '无法派活：' + a.blocked; main = '<span class="bad">无法派活：' + esc(a.blocked) + '</span>';
    } else if (mode === 'named') {
      kind = 'named'; mainText = '点名才用'; main = '<span class="warn">点名才用</span>';
    } else if (a.needsConfirm) {
      kind = 'confirm'; mainText = '今日需确认'; main = '<span class="warn">今日需确认</span>';
    } else if (a.hint && a.hint.skip) {
      kind = 'skip'; mainText = '先跳过'; main = '<span class="warn">先跳过</span>';
    }

    // 行内只放状态词和最多一个短标签，完整原因放在悬停和展开详情里
    let tag = '', tagCls = 'muted';
    if (kind !== 'blocked') {
      if (kind === 'named' && hint.skip) { tag = '先跳过'; tagCls = 'warn'; }
      else if (kind === 'ok' && hint.use_first) { tag = '优先用'; tagCls = 'good'; }
      else if ((kind === 'ok' || kind === 'confirm') && hint.caution) { tag = '余额低'; tagCls = 'warn'; }
      else if (a.schedule) { tag = '已设时段'; tagCls = 'muted'; }
      else if (a.quotaText && /太旧|过期/.test(a.quotaText)) { tag = '读数过期'; tagCls = 'warn'; }
      else if (a.quotaText && /读不到/.test(a.quotaText)) { tag = '读不到额度'; tagCls = 'muted'; }
      else if (a.notice) { tag = '待确认'; tagCls = 'warn'; }
    }

    const details = [];
    if (kind === 'blocked' && a.blocked) details.push('无法派活：' + a.blocked);
    if (kind === 'confirm' && a.confirmNote) details.push(a.confirmNote);
    [hint.skip, hint.use_first, hint.caution, a.quotaText, a.schedule, a.notice].filter(Boolean).forEach(function (x) {
      details.push(x);
    });
    const title = (kind === 'blocked' ? [mainText].concat(details.slice(1)) : [mainText].concat(details)).join('\n');
    return {
      html: main + (tag ? '<span class="acct-sep">·</span><span class="acct-tag ' + tagCls + '">' + esc(tag) + '</span>' : ''),
      title: title,
      details: details
    };
  }

  function quotaCls(left) {
    if (left == null) return 'muted';
    if (left <= 10) return 'bad';
    if (left <= 25) return 'warn';
    return '';
  }

  function quotaCell(w) {
    if (!w) return '<span class="acct-q empty" aria-hidden="true"></span>';
    const pct = w.left == null ? '未知' : Math.floor(w.left) + '%';
    const cls = quotaCls(w.left);
    return '<span class="acct-q"><span class="acct-q-label">' + esc(w.label) + '</span><span class="acct-q-val' + (cls ? ' ' + cls : '') + '">' + esc(pct) + '</span></span>';
  }

  function quotaHtml(a) {
    const list = a.quota || [];
    if (!list.length) {
      const short = a.quotaText && /不提供/.test(a.quotaText) ? '不提供额度'
        : a.quotaText && /读不到/.test(a.quotaText) ? '读不到额度'
          : a.quotaText ? '读数未知' : '—';
      return '<span class="acct-q-none muted">' + esc(short) + '</span>';
    }
    const isShort = function (w) { return /小时|5h/i.test(w.label); };
    const isLong = function (w) { return /周|月|week|month/i.test(w.label); };
    if (list.length <= 2 && list.every(function (w) { return isShort(w) || isLong(w); })) {
      const left = list.find(isShort) || null;
      const right = list.find(isLong) || null;
      if (left !== right && (!left || !right || list.length === 2)) {
        return quotaCell(left) + quotaCell(right);
      }
    }
    return list.map(quotaCell).join('');
  }

  function modelsDetail(a) {
    if (!a.canDispatch) return '';
    const list = (a.models || []).filter(function (m) { return m.grade; });
    if (!list.length) return '';
    const groups = new Map();
    list.forEach(function (m) {
      if (!groups.has(m.grade)) groups.set(m.grade, []);
      groups.get(m.grade).push(m.model);
    });
    const order = GRADES.concat(Array.from(groups.keys()).filter(function (g) { return GRADES.indexOf(g) < 0; }));
    const rows = order.filter(function (g) { return groups.has(g); }).map(function (g) {
      return '<div class="acct-grade-row"><span class="acct-grade-name">' + esc(g) + '</span>' +
        '<div class="meta-chips">' + groups.get(g).map(function (model) {
          return '<span class="meta-chip model">' + esc(model) + '</span>';
        }).join('') + '</div></div>';
    });
    return rows.length ? '<div class="acct-models">' + rows.join('') + '</div>' : '';
  }

  function scheduleTip(a) {
    if (a.schedule) return '通过 AI 设定时段。当前：' + a.schedule + '，点击可修改';
    if (a.lastSchedule) return '通过 AI 设定时段。有历史设置时先恢复，再点一次可修改';
    return '通过 AI 设定时段';
  }

  function accounts(d) {
    return section('账号派活状态', '',
      '<div class="dispatch-accounts">' + d.accounts.map(function (a) {
        const tag = a.label !== a.vendor ? a.command || a.label : '';
        const fullName = a.vendor + (tag ? ' ' + tag : '');
        const key = 'acct-' + a.id;
        const open = state.open.has(key);
        const now = nowParts(a);
        const models = modelsDetail(a);
        const detailLines = now.details.map(function (line) { return '<div class="acct-reason">' + esc(line) + '</div>'; }).join('');
        const detailHtml = open
          ? '<div class="dispatch-account-detail">' + models +
            (detailLines ? '<div class="acct-reasons">' + detailLines + '</div>' : '') +
            (!models && !detailLines ? '<div class="acct-reason muted">无额外说明</div>' : '') +
          '</div>'
          : '';
        return '<div class="dispatch-account' + (open ? ' expanded' : '') + '" data-acct="' + esc(a.id) + '">' +
          '<div class="dispatch-account-row" data-acct-toggle="' + esc(a.id) + '">' +
            renderAgentIcon({ tool: a.client, name: a.vendor }) +
            '<div class="who" title="' + esc(fullName) + '"><strong>' + esc(a.vendor) + '</strong>' + (tag ? ' <span class="agent-account">' + esc(tag) + '</span>' : '') + '</div>' +
            '<div class="left"' + (a.quotaText ? ' title="' + esc(a.quotaText) + '"' : '') + '>' + quotaHtml(a) + '</div>' +
            '<div class="now"' + (now.title ? ' title="' + esc(now.title) + '"' : '') + '>' + now.html + '</div>' +
            (a.canDispatch ? '<div class="access-dispatch" role="group" aria-label="' + esc(fullName) + ' 的派活权限">' + PERMISSION.map(function (p) {
              const on = !a.schedule && a.dispatch === p[0];
              return '<button type="button" class="seg-btn' + (on ? ' active' : '') + '" data-permission="' + p[0] + '" data-account="' + esc(a.id) + '" title="' + esc(p[2]) + '" aria-pressed="' + on + '"' + (state.busy ? ' disabled' : '') + '>' + p[1] + '</button>';
            }).join('') + '<button type="button" class="seg-btn' + (a.schedule ? ' active' : '') + '" data-schedule="' + esc(a.id) + '" title="' + esc(scheduleTip(a)) + '" aria-pressed="' + !!a.schedule + '"' + (state.busy ? ' disabled' : '') + '>自定义</button></div>' : '<div class="muted no-entry">无派活入口</div>') +
            '<button type="button" class="acct-arrow" data-acct-toggle="' + esc(a.id) + '" aria-expanded="' + open + '" aria-label="' + esc((open ? '收起 ' : '展开 ') + fullName + ' 详情') + '">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>' +
            '</button>' +
          '</div>' + detailHtml + '</div>';
      }).join('') + '</div>', 'accounts');
  }

  function prompts(d) {
    return section('给 AI 的提示词', 'AI 选号时读取以下原文，点击右侧按钮可通过 AI 修改。',
      d.prompts.map(function (p, i) {
        const key = 'prompt-' + i;
        return '<details class="dispatch-prompt" data-fold="' + key + '"' + (state.open.has(key) ? ' open' : '') + '><summary><strong>' + esc(p.title) + '</strong><span>' + esc(p.error || p.when) + '</span><button type="button" class="btn btn-sm btn-secondary" data-edit-prompt="' + esc(p.id) + '">让 AI 修改</button></summary>' +
          (p.text ? '<pre>' + esc(p.text) + '</pre>' : '') + '<p class="dispatch-note">文件：' + esc(p.path) + '</p></details>';
      }).join(''), 'prompts');
  }

  function recent(d) {
    if (!d.recent.length) return section('最近派的活', '', '<p class="dispatch-note">' + (d.error ? '暂时无法读取。' : '暂无记录。') + '</p>', 'recent');
    const all = state.open.has('recent');
    return section('最近派的活', '点击条目查看详情。',
      '<div class="dispatch-recent">' + d.recent.slice(0, all ? d.recent.length : RECENT_SHOWN).map(function (t) {
        return '<button type="button" class="dispatch-task" data-open-task="' + esc(t.id) + '">' +
          '<span class="top"><strong>' + esc(t.name) + '</strong><span class="muted">' + esc(t.statusText) + ' · ' + esc(formatClock(t.at)) + '</span></span>' +
          '<span class="pick">' + esc([accountName(d, t.account), t.model, t.effort].filter(Boolean).join(' · ')) + '</span>' +
          (t.byUser ? '<span>AI 标注用户点名：“' + esc(t.quote || '') + '”</span>' : '<span>AI 选择</span>') +
          '<span>理由：' + esc(t.reason || '未填写') + '</span></button>';
      }).join('') + '</div>' + (d.recent.length > RECENT_SHOWN && !all ? '<button type="button" class="more-btn" data-show-all="recent">展开其余 ' + (d.recent.length - RECENT_SHOWN) + ' 条</button>' : ''), 'recent');
  }

  function accountName(d, id) {
    const a = d.accounts.find(function (x) { return x.id === id; });
    return !a ? id : a.label !== a.vendor ? a.vendor + ' ' + (a.command || a.label) : a.vendor;
  }

  // One line per model over all kinds of work; the kinds and the reasons are one click away.
  function byModel(rows) {
    const models = new Map();
    rows.forEach(function (r) {
      const key = r.client + '/' + r.model;
      const m = models.get(key) || { key: key, client: r.client, model: r.model, sent: 0, refused: 0, partial: 0, inWindow: 0, kinds: [] };
      m.sent += r.dispatched;
      m.refused += r.refused;
      m.partial += r.partial;
      m.inWindow += r.inWindow || 0;
      if (r.dispatched) m.kinds.push(r);
      models.set(key, m);
    });
    return Array.from(models.values());
  }

  function sum(list, key) { return list.reduce(function (n, x) { return n + x[key]; }, 0); }
  function share(x) { const n = x.refused + x.partial; return !x.sent ? '' : !n ? '0%' : (n / x.sent * 100 < 1 ? '不到 1' : Math.round(n / x.sent * 100)) + '%'; }

  function refusalRow(d, m) {
    const key = 'refused-' + m.key;
    const open = state.open.has(key);
    const no = m.refused + m.partial;
    const list = (d.refused || []).filter(function (r) { return r.client === m.client && r.model === m.model; });
    return '<div class="refusal-model' + (open ? ' open' : '') + '"><button type="button" class="refusal-row" data-toggle="' + esc(key) + '" aria-expanded="' + open + '">' +
        '<span class="name" title="' + esc(m.model === UNKNOWN ? '未记录模型' : m.model) + '">' + (m.model === UNKNOWN ? '未记录模型' : esc(m.model)) + '</span><span>' + m.sent + ' 次</span><span class="' + (no ? 'bad' : 'muted') + '">' + no + ' 次</span>' +
        '<span class="share"><i style="width:' + (m.sent ? Math.min(100, no / m.sent * 100) : 0) + '%"></i></span><span>' + share(m) + '</span>' +
        '<span class="' + (m.inWindow ? 'warn' : 'muted') + '">' + (m.inWindow ? m.inWindow + ' 次' : '—') + '</span></button>' +
      (open ? '<div class="refusal-more"><p>' + m.kinds.slice().sort(function (a, b) { return b.dispatched - a.dispatched; }).map(function (k) {
        const n = k.refused + k.partial;
        return esc(CATEGORIES[k.category] || k.category) + ' ' + k.dispatched + ' 次' + (n ? '<span class="bad">，拒 ' + n + '</span>' : '');
      }).join(' · ') + '</p>' + list.map(function (r) {
        return '<div class="refusal-one"><span class="muted">' + esc(formatClock(r.at)) + ' · ' + (r.inWindow ? '窗口直接对话' : esc(CATEGORIES[r.category] || r.category) + ' · ' + (r.partial ? '部分拒绝' : '整项拒绝')) +
          (r.doneBy ? ' · 后来由 ' + esc(r.doneBy) + ' 做成' : '') + '</span>' + esc(r.reason) + '</div>';
      }).join('') + (list.length ? '' : '<p class="muted">无拒绝记录。</p>') + '</div>' : '') + '</div>';
  }

  function refusals(d) {
    const models = byModel(d.refusals);
    if (!models.length) return section('谁拒绝过什么', '', '<p class="dispatch-note">' + (d.error ? '暂时无法读取。' : '暂无记录。') + '</p>', 'refusals');
    const whole = sum(models, 'refused');
    const partial = sum(models, 'partial');
    const chat = sum(models, 'inWindow');
    const clients = Array.from(new Set(models.map(function (m) { return m.client; }))).map(function (c) {
      const list = models.filter(function (m) { return m.client === c; }).sort(function (a, b) { return (a.model === UNKNOWN) - (b.model === UNKNOWN) || b.sent - a.sent || b.inWindow - a.inWindow; });
      return { client: c, list: list, sent: sum(list, 'sent'), refused: sum(list, 'refused'), partial: sum(list, 'partial'), inWindow: sum(list, 'inWindow') };
    }).sort(function (a, b) { return b.sent - a.sent; });
    return section('谁拒绝过什么', '共安排 <strong>' + sum(models, 'sent') + '</strong> 次，拒绝 <strong>' + (whole + partial) + '</strong> 次（整项 ' + whole + ' 次，部分 ' + partial + ' 次）。' +
      (chat ? '另含窗口直接对话 ' + chat + ' 次，不计入占比。' : '') + '派发同类任务时提供给 AI 参考，不自动排除。',
      '<div class="refusal-board"><div class="refusal-row head"><span class="name">模型</span><span>安排</span><span>拒绝</span><span></span><span>占比</span><span>窗口里拒绝</span></div>' + clients.map(function (c) {
        return '<div class="refusal-client">' + renderAgentIcon({ tool: c.client, name: c.client }) + '<strong>' + esc(VENDORS[c.client] || c.client) + '</strong><span class="muted">安排 ' + c.sent + ' 次，拒绝 ' + (c.refused + c.partial) + ' 次' + (c.sent ? '，占 ' + share(c) : '') + '</span></div>' +
          c.list.map(function (m) { return refusalRow(d, m); }).join('');
      }).join('') + '</div>', 'refusals');
  }

  // ---- work that was not done well enough ----
  function modelName(m) { return m === UNKNOWN ? '未记录模型' : m; }
  function effortName(e) { return e === 'none' ? '不分档位' : e; }
  function kindName(c) { return CATEGORIES[c] || c; }
  // 合并几类活时用次数重新相除，不平均各类的占比；算法同接口
  function rateOf(x) { return x.judged ? Math.round(x.ability / x.judged * 1000) / 10 : null; }
  function able(x, rate) { return rate == null ? '—' : x.ability + ' 次 · ' + rate + '%'; }
  function few(small) { return small ? '<small class="muted">次数较少</small>' : ''; }
  function guessed(n) { return n ? '<small class="muted">含 ' + n + ' 次按旧记录推断</small>' : ''; }

  function levelOf(x) { return LEVELS.findIndex(function (l) { return l[0] === (x.difficulty || null); }); }

  // split: rows that carry a difficulty stay apart by it
  function byLevel(rows, split) {
    const levels = new Map();
    rows.forEach(function (r) {
      const key = [r.client, r.model, r.effort].concat(split ? [r.difficulty || 'none'] : []).join('/');
      let m = levels.get(key);
      if (!m) {
        m = { key: key, client: r.client, model: r.model, effort: r.effort, split: split, difficulty: r.difficulty || null, kinds: [] };
        COUNTS.forEach(function (c) { m[c] = 0; });
        levels.set(key, m);
      }
      COUNTS.forEach(function (c) { m[c] += r[c] || 0; });
      m.kinds.push(r);
    });
    return Array.from(levels.values());
  }

  function raiseBox(rows) {
    const list = rows.filter(function (r) { return r.raiseEffort; });
    if (!list.length) return '<p class="outcome-none">建议加档：没有。</p>';
    return '<div class="outcome-raise"><strong>建议加档</strong><ul>' + list.map(function (r) {
      return '<li><b>' + esc(kindName(r.category)) + '</b>活：' + esc(VENDORS[r.client] || r.client) + ' 的 ' + esc(modelName(r.model)) + '，' + esc(effortName(r.effort)) + ' 档。' +
        r.judged + ' 次有结论，<span class="bad">' + r.ability + ' 次能力不够（' + r.rate + '%）</span>' + (r.abilityInferred ? '<span class="muted">，其中 ' + r.abilityInferred + ' 次是旧记录推断</span>' : '') + '</li>';
    }).join('') + '</ul></div>';
  }

  function doer(b) { return [VENDORS[b.client] || b.client, b.model, b.effort === 'none' ? '' : b.effort].filter(Boolean).join(' · '); }

  function reworkList(r) {
    return '<ol class="outcome-rounds">' + r.reworks.map(function (w) {
      return '<li><span class="muted">' + esc(formatClock(w.at)) + ' · ' + esc(w.causeLabel) + (w.retry ? ' · 换人重派' : '') + '</span>' + esc(w.detail || '没写说明') + '</li>';
    }).join('') + '</ol>';
  }

  function caseOf(r) {
    const rounds = r.reworks;
    // the verdict's own words, unless a round below already says them
    const said = !rounds ? esc(r.detail || '没写哪里不行')
      : r.detail && !rounds.some(function (w) { return w.detail === r.detail; }) ? esc(r.detail)
        : rounds.length ? '' : '没写哪里不行';
    return '<div class="refusal-one"><span class="muted">' + esc(formatClock(r.at)) + ' 派 · ' + esc(kindName(r.category)) + ' · ' + esc(r.verdictLabel) +
      (rounds && r.causeLabel ? ' · ' + esc(r.causeLabel) : '') +
      (r.sourceLabel || !rounds ? ' · <span class="source' + (r.source === 'inferred' ? ' guess' : '') + '">' + esc(r.sourceLabel) + '</span>' : '') +
      (r.doneBy ? ' · 后来由 ' + esc(doer(r.doneBy)) + ' 做成' : '') + '</span><strong>' + esc(r.name) + '</strong>' +
      (rounds ? ' <span class="outcome-count">返工 ' + rounds.length + ' 轮</span>' : '') +
      (said ? '<br>' + said : '') + (rounds && rounds.length ? reworkList(r) : '') + '</div>';
  }

  function missing(m, items) {
    const isAbility = function (x) { return x.cause === undefined || x.cause === 'ability'; }; // an older list only held these
    if (m.ability > items.filter(isAbility).length) return '其余 ' + (m.ability - items.filter(isAbility).length) + ' 条较早记录未显示。';
    const listed = items.reduce(function (n, r) { return n + (r.reworks ? r.reworks.length : 0); }, 0);
    if (items.some(function (r) { return r.reworks; }) && m.rounds > listed) return '其余 ' + (m.rounds - listed) + ' 轮较早返工未显示。';
    const any = m.ability || items.some(function (r) { return (r.reworks || []).some(function (w) { return w.cause === 'ability'; }); });
    return any ? '' : '无能力不足记录。';
  }

  function levelMore(o, m) {
    const kinds = m.kinds.slice().sort(function (a, b) { return b.ability - a.ability || b.dispatched - a.dispatched; }).map(function (k) {
      return '<li><b>' + esc(kindName(k.category)) + '</b> 派 ' + k.dispatched + ' 次，一次做成 ' + k.firstPass + '，返工后做成 ' + k.reworked + '，没做成 ' + k.failed + '，能力不够 ' +
        (k.rate == null ? '待结论' : '<span class="' + (k.ability ? 'bad' : 'muted') + '">' + able(k, k.rate) + '</span>') +
        (k.pending ? '，待结论 ' + k.pending : '') + (k.rounds === undefined ? '' : '，返工 ' + k.rounds + ' 轮') + (k.raiseEffort && !m.split ? ' <span class="warn">建议加档</span>' : '') + (k.smallSample && k.judged ? ' <small class="muted">次数较少</small>' : '') + '</li>';
    }).join('');
    const items = o.items.filter(function (r) { return r.client === m.client && r.model === m.model && r.effort === m.effort && (!m.split || levelOf(r) === levelOf(m)); });
    const others = OTHERS.filter(function (x) { return m[x[0]]; }).map(function (x) { return x[1] + ' ' + m[x[0]] + ' 次'; });
    const rest = missing(m, items);
    return '<div class="refusal-more"><ul class="outcome-kinds">' + kinds + '</ul>' + items.map(caseOf).join('') + (rest ? '<p class="muted">' + rest + '</p>' : '') +
      (others.length ? '<p class="muted">其他原因（不算模型的）：' + others.join('，') + '。</p>' : '') + '</div>';
  }

  function levelRow(o, m, rounds) {
    const key = 'outcome-' + m.key;
    const open = state.open.has(key);
    const rate = rateOf(m);
    const raise = !m.split && m.kinds.some(function (k) { return k.raiseEffort; }); // the rule counts all difficulties together
    return '<div class="refusal-model' + (open ? ' open' : '') + '"><button type="button" class="refusal-row outcome-row' + (rounds ? ' with-rounds' : '') + '" data-toggle="' + esc(key) + '" aria-expanded="' + open + '">' +
        '<span class="name">' + esc(modelName(m.model)) + ' <span class="level">' + esc(effortName(m.effort)) + '</span>' + (m.split ? ' <span class="difficulty">难度：' + LEVELS[levelOf(m)][1] + '</span>' : '') + (raise ? ' <span class="warn">建议加档</span>' : '') + '</span>' +
        '<span data-label="派了">' + m.dispatched + ' 次' + (m.pending ? '<small class="muted">' + m.pending + ' 次待结论</small>' : '') + '</span>' +
        '<span data-label="一次做成">' + m.firstPass + '</span><span data-label="返工后做成">' + m.reworked + '</span><span data-label="没做成">' + m.failed + '</span>' +
        (rounds ? '<span data-label="返工轮数"><span class="' + (m.rounds ? '' : 'muted') + '">' + m.rounds + ' 轮</span></span>' : '') +
        '<span data-label="能力不够"><span class="' + (m.ability ? 'bad' : 'muted') + '">' + able(m, rate) + '</span>' + guessed(m.abilityInferred) + few(m.judged && m.judged < SMALL) + '</span></button>' +
      (open ? levelMore(o, m) : '') + '</div>';
  }

  function viewSwitch(split) {
    const button = function (value, on, text) { return '<button type="button" class="seg-btn' + (on ? ' active' : '') + '" data-outcome-view="' + value + '" aria-pressed="' + on + '">' + text + '</button>'; };
    return '<div class="segmented outcome-view" role="group" aria-label="统计怎么分">' + button('all', !split, '合计') + button('difficulty', split, '按难度') + '</div>';
  }

  function outcomes(d) {
    const o = d.outcomes;
    const title = '模型任务未完成统计';
    const plainNote = function (text) { return section(title, '', '<p class="dispatch-note">' + text + '</p>', 'outcomes'); };
    if (d.error && (!o || o.state !== 'ok')) return plainNote('暂时无法读取。');
    if (!o || o.state === 'old') return plainNote('重启调度程序后生成数据。');
    if (o.state !== 'ok') return plainNote('读取失败：' + esc(o.error));
    // an older scheduler gives neither the split nor the rounds: then the table looks as it used to
    const splittable = !!o.byDifficulty && o.byDifficulty.length > 0 && o.byDifficulty.every(function (r) { return r.difficulty !== undefined; });
    const split = splittable && state.open.has(BY_DIFFICULTY);
    const rounds = o.stats.some(function (r) { return r.rounds !== undefined; });
    const levels = byLevel(split ? o.byDifficulty : o.stats, split);
    if (!levels.length) return plainNote('暂无数据。');
    const clients = Array.from(new Set(levels.map(function (m) { return m.client; }))).map(function (c) {
      const list = levels.filter(function (m) { return m.client === c; }).sort(function (a, b) {
        return (a.model === UNKNOWN) - (b.model === UNKNOWN) || a.model.localeCompare(b.model) || EFFORTS.indexOf(a.effort) - EFFORTS.indexOf(b.effort) || levelOf(a) - levelOf(b);
      });
      return { client: c, list: list, sent: sum(list, 'dispatched'), judged: sum(list, 'judged'), ability: sum(list, 'ability'), rounds: sum(list, 'rounds') };
    }).sort(function (a, b) { return b.sent - a.sent; });
    return section(title,
      '仅统计<strong>「模型能力不够」</strong>的情况（不含任务不清、外部原因、需求变更）。占比为<strong>能力不够 ÷ 已有结论次数</strong>（不含待结论）。仅作提醒，不自动更换模型。' + (rounds ? '返工轮数按每轮累加。' : ''),
      raiseBox(o.stats) + (splittable ? viewSwitch(split) : '') +
      (split ? '<p class="dispatch-note">2026-12-25 起必填难度，更早记录归入「没填」。</p>' : '') +
      '<div class="refusal-board outcome-board"><div class="refusal-row outcome-row head' + (rounds ? ' with-rounds' : '') + '"><span class="name">模型和档位</span><span>派了</span><span>一次做成</span><span>返工后做成</span><span>没做成</span>' + (rounds ? '<span>返工轮数</span>' : '') + '<span>能力不够</span></div>' +
      clients.map(function (c) {
        return '<div class="refusal-client">' + renderAgentIcon({ tool: c.client, name: c.client }) + '<strong>' + esc(VENDORS[c.client] || c.client) + '</strong><span class="muted">派了 ' + c.sent + ' 次，能力不够 ' + c.ability + ' 次' + (c.judged ? '，占 ' + rateOf(c) + '%' : '') + (rounds ? '，返工 ' + c.rounds + ' 轮' : '') + '</span></div>' +
          c.list.map(function (m) { return levelRow(o, m, rounds); }).join('');
      }).join('') + '</div>', 'outcomes');
  }

  const reasons = {
    overlap_skipped: '上一轮还没结束，已跳过', dispatched: '已派出', dispatching: '正在派活',
    no_candidate: '看板暂无合适账号', dispatch_failed: '派活失败', interrupted: '执行中断，结果未知',
    cooldown: '五小时冷却中', window_active: '已有倒计时', quota_unknown: '额度读数不确定',
    unavailable: '账号不可用', disabled: '未开启', line_down: '线路不可用', busy: '账号有任务',
    account_changed: '账号已变更，请重新勾选', sending: '正在发送', sent: '已发送', failed: '发送失败'
  };
  function last(row) {
    return row.lastStatus ? esc((row.lastAt ? new Date(row.lastAt).toLocaleString() + ' · ' : '') +
      (reasons[row.lastStatus] || row.lastStatus)) : '尚未运行';
  }
  function timersPart() {
    if (!state.jobs) return section('定时任务', '调度未连接或版本过旧。', '', 'timers');
    const button = (action, text) => '<button type="button" class="seg-btn" data-cron="' + action + '">' + text + '</button>';
    const jobs = state.jobs.map(row => '<div class="timer-row" data-job="' + esc(row.id) + '"><strong>' + esc(row.name) +
      '</strong><code>' + esc(row.expr) + '</code><span>' + esc(row.category) + ' · ' +
      (row.enabled ? '下次 ' + esc(new Date(row.next).toLocaleString()) : '已停用') + '</span>' +
      button(row.enabled ? 'disable' : 'enable', row.enabled ? '停用' : '启用') + button('edit', '编辑') +
      button('run-now', '立即试跑') + button('remove', '删除') +
      '<span class="muted">' + last(row) + '</span>' + (row.task ? '<button type="button" class="seg-btn" data-open-task="' +
        esc(row.task) + '">' + esc(row.statusLabel || row.status) + ' · ' + esc(row.task.slice(0, 8)) + '</button>' : '') + '</div>').join('');
    const form = '<details class="timer-form"><summary>新增或编辑定时任务</summary><form class="timer-row">' +
      '<input type="hidden" name="id"><input name="name" required placeholder="任务名称">' +
      '<input name="expr" required placeholder="分 时 日 月 周" value="0 8 * * 1-5">' +
      '<input name="category" required placeholder="看板类别"><select name="difficulty"><option value="easy">简单</option>' +
      '<option value="normal">普通</option><option value="hard">难</option></select>' +
      '<input name="cwd" required placeholder="工作目录绝对路径"><textarea name="prompt" required placeholder="任务正文"></textarea>' +
      '<button class="seg-btn" type="submit">保存</button><button type="reset" class="seg-btn">清空</button></form></details>';
    return section('定时任务', '按本机时间填写五段 Cron（分、时、日、月、周，如 0 8 * * 1-5 表示工作日 8:00）。新增后自动启用，试跑会实际派活。', '<div class="timer-jobs">' + jobs + '</div>' + form, 'timers');
  }

  function wakeupPart() {
    const wake = state.wake;
    if (!wake) return '<div data-part="wakeup" hidden></div>';
    const controls = '<label><input type="checkbox" data-wake="global"' + (wake.enabled ? ' checked' : '') + '> 开启轻唤醒</label>' +
      wake.accounts.map(a => '<div class="timer-row" data-wake-id="' + esc(a.account) + '"><label><input data-wake="set" type="checkbox"' +
        (a.enabled ? ' checked' : '') + '> ' + esc(a.account) + '</label> 每天 <input type="time" data-wake="time" value="' + esc(a.time) + '">' +
        '<button class="seg-btn" data-cron="wake"' + (wake.enabled && a.enabled ? '' : ' disabled') + '>立即试跑</button>' +
        '<span class="muted">' + last(a) + (a.sentAt ? ' · 上次发送 ' + esc(new Date(a.sentAt).toLocaleString()) : '') + '</span></div>').join('');
    return section('额度窗口轻唤醒（默认关闭）', '可能消耗额度，并引起服务商对请求频率或自动化行为的关注，请自行决定。仅对已勾选且允许自动派活的账号生效；已有 5 小时倒计时或读数不明时跳过，发送后冷却 5 小时。', controls, 'wakeup');
  }

  async function changeTimer(route, body) {
    if (state.saving) return;
    state.saving = true;
    const controls = view.querySelectorAll?.('[data-wake], [data-cron], .timer-form button') || [];
    const restore = Array.from(controls, el => [el, el.disabled]);
    for (const el of controls) el.disabled = true;
    let refresh = true;
    try {
      const result = await apiPost('/api/' + route, body);
      showToast(body.action === 'run-now' ? last(result) : '已保存');
    } catch (error) {
      showToast(error.message || '操作失败，请刷新核对');
      refresh = body.action !== 'add' && body.action !== 'update';
    } finally {
      try {
        if (refresh) {
          await loadTimers();
          render();
        }
      } finally {
        for (const [el, disabled] of restore) el.disabled = disabled;
        state.saving = false;
      }
    }
  }

  view.addEventListener('submit', function (e) {
    if (!e.target.closest('.timer-form')) return;
    e.preventDefault();
    const input = Object.fromEntries(new FormData(e.target));
    changeTimer('cron', { ...input, action: input.id ? 'update' : 'add' });
  });
  view.addEventListener('change', function (e) {
    const key = e.target.getAttribute('data-wake');
    if (!key) return;
    if (key === 'global') return changeTimer('wakeup', { action: 'global', enabled: e.target.checked });
    const row = e.target.closest('[data-wake-id]');
    if (key === 'time') return changeTimer('wakeup', { action: 'time', account: row.dataset.wakeId, time: e.target.value });
    changeTimer('wakeup', { action: 'set', account: row.dataset.wakeId, enabled: row.querySelector('[type=checkbox]').checked,
      time: row.querySelector('[type=time]').value });
  });

  function timerAction(button) {
    const action = button.dataset.cron;
    if (action === 'wake') return changeTimer('wakeup', { action: 'run-now', account: button.closest('[data-wake-id]').dataset.wakeId });
    const id = button.closest('[data-job]').dataset.job;
    if (action === 'edit') {
      const details = view.querySelector('.timer-form'), form = details.querySelector('form');
      const row = state.jobs.find(x => x.id === id);
      for (const key of ['id', 'name', 'expr', 'cwd', 'prompt', 'category', 'difficulty']) form.elements.namedItem(key).value = row[key];
      details.open = true;
      form.elements.namedItem('name').focus();
      return;
    }
    if (action === 'remove' && button.textContent === '删除') { button.textContent = '确认删除'; return; }
    return changeTimer('cron', { action, id });
  }

  function partList(d) {
    const alertHtml = state.dispatchError
      ? '<div class="alert-box visible" data-part="dispatch-error" role="alert"><span>' + esc(state.dispatchError) + '</span></div>'
      : d && d.error
        ? '<div class="alert-box visible warn" data-part="dispatch-error" role="status"><span>' + esc(d.error) + '。仍可查看规则和提示词。</span></div>'
        : '<div data-part="dispatch-error" hidden></div>';
    const list = [
      { key: 'dispatch-error', html: alertHtml },
      { key: 'board', html: '<div id="board-host" data-part="board"></div>' }
    ];
    if (d) {
      list.push(
        { key: 'steps', html: steps(d) },
        { key: 'accounts', html: accounts(d) },
        { key: 'prompts', html: prompts(d) },
        { key: 'recent', html: recent(d) },
        { key: 'refusals', html: refusals(d) },
        { key: 'outcomes', html: outcomes(d) }
      );
    }
    list.push(
      { key: 'timers', html: timersPart() },
      { key: 'wakeup', html: wakeupPart() }
    );
    return list;
  }

  function html(d) {
    return partList(d).map(function (p) { return p.html; }).join('');
  }

  function topbarSpec() {
    let pill = null;
    if (state.ready) {
      pill = state.dispatchError
        ? { tone: 'stale', text: '读取失败' }
        : { tone: '', text: (state.data ? state.data.accounts.filter(function (a) { return a.autoPick; }).length : 0) + ' 个账号可自动派活' };
    }
    return {
      pill: pill,
      actions: '<button type="button" class="btn btn-secondary" id="topRefreshDispatchBtn" title="快捷键 F5"><span>刷新</span></button>'
    };
  }

  function renderTopbar(force) {
    if (!isActive()) return;
    const spec = topbarSpec();
    const key = JSON.stringify(spec);
    if (!force && lastTopbarKey === key) return;
    lastTopbarKey = key;
    topbar.set(spec);
  }

  function clearSlowTimer() {
    if (slowTimer) { clearTimeout(slowTimer); slowTimer = null; }
  }

  function armSlowTimer() {
    if (slowTimer || state.ready || !isActive() || typeof setTimeout !== 'function') return;
    slowTimer = setTimeout(function () {
      slowTimer = null;
      if (!state.ready && isActive()) {
        state.slow = true;
        render();
      }
    }, SLOW_MS);
  }

  function canPatch(parts) {
    if (!view.__parts || typeof view.querySelector !== 'function') return false;
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
    if (view.__parts.size !== parts.length) return false;
    return parts.every(function (p) { return view.__parts.has(p.key); });
  }

  function patchPart(key, nextHtml) {
    const target = view.querySelector('[data-part="' + key + '"]');
    if (!target || typeof target.replaceWith !== 'function') return false;
    const holder = document.createElement('div');
    holder.innerHTML = nextHtml;
    const nextEl = holder.firstElementChild;
    if (!nextEl) return false;
    if (key === 'timers') {
      const oldJobs = target.querySelector && target.querySelector('.timer-jobs');
      const newJobs = nextEl.querySelector && nextEl.querySelector('.timer-jobs');
      if (oldJobs && newJobs) {
        if (oldJobs.innerHTML !== newJobs.innerHTML) oldJobs.innerHTML = newJobs.innerHTML;
        return true;
      }
    }
    target.replaceWith(nextEl);
    return true;
  }

  function render() {
    if (board && board.state && board.state.dragging) return; // 手里正拖着，整页也先不重画，拖完会补
    if (!state.ready) {
      const waiting = state.slow ? '<div class="empty-state"><h3>正在读取…</h3></div>' : '';
      if (view.__html !== waiting) {
        view.innerHTML = waiting;
        view.__html = waiting;
        view.__parts = null;
      }
      if (isActive()) renderTopbar();
      return;
    }
    const parts = partList(state.data);
    const next = parts.map(function (p) { return p.html; }).join('');
    if (view.__html !== next) {
      const box = scroller && scroller();
      const scrollTop = box ? box.scrollTop : null;
      let patched = false;
      if (canPatch(parts)) {
        patched = true;
        for (const part of parts) {
          if (part.key === 'board') continue;
          if (view.__parts.get(part.key) === part.html) continue;
          if (!patchPart(part.key, part.html)) { patched = false; break; }
        }
      }
      if (!patched) {
        view.innerHTML = next;
        // 看板自己管自己那块：整页重画后把它接回去，正在拖、正在填的不受影响
        if (board) { const host = view.querySelector && view.querySelector('#board-host'); if (host) board.bind(host); }
      }
      view.__html = next;
      view.__parts = new Map(parts.map(function (p) { return [p.key, p.html]; }));
      if (scrollTop !== null && box.scrollTop !== scrollTop) box.scrollTop = scrollTop;
    }
    if (isActive()) renderTopbar();
  }

  async function loadTimers() {
    const [jobs, wake] = await Promise.allSettled([apiGet('/api/cron'), apiGet('/api/wakeup')]);
    state.jobs = Array.isArray(jobs.value) ? jobs.value : null;
    state.wake = Array.isArray(wake.value?.accounts) ? wake.value : null;
  }

  async function loadDispatch() {
    try {
      const next = await apiGet('/api/dispatch');
      if (!next || !Array.isArray(next.accounts)) throw new Error('bad dispatch response');
      state.data = next;
      state.dispatchError = '';
    } catch (_) {
      state.dispatchError = '读取派活数据失败，请刷新重试。';
    }
  }

  function load(options) {
    const opts = options || {};
    if (!state.ready && !opts.quiet) armSlowTimer();
    if (state.loading) {
      if (opts.force || (!opts.quiet && state.ready)) state.reloadAgain = true;
      return state.loadPromise;
    }
    state.loading = true;
    state.loadPromise = (async function () {
      try {
        await Promise.allSettled([
          loadDispatch(),
          state.saving ? Promise.resolve() : loadTimers(),
          board ? board.load() : Promise.resolve()
        ]);
        state.ready = true;
        state.slow = false;
        clearSlowTimer();
        render();
      } finally {
        state.loading = false;
        state.loadPromise = null;
        if (state.reloadAgain) {
          state.reloadAgain = false;
          await load({ quiet: true });
        }
      }
    })();
    return state.loadPromise;
  }

  function prefetch() {
    if (state.ready || state.loading) return state.loadPromise;
    return load({ quiet: true });
  }

  function enter() {
    if (!state.ready) {
      armSlowTimer();
      render();
      return load();
    }
    render();
    if (isActive()) renderTopbar(true);
    if (board && board.fit) board.fit();
    return load({ quiet: true });
  }

  function leave() {
    clearSlowTimer();
  }

  async function setPermission(button) {
    if (state.busy || button.getAttribute('aria-pressed') === 'true') return;
    const label = button.textContent;
    const body = { account: button.getAttribute('data-account'), dispatch: button.getAttribute('data-permission') };
    state.busy = true;
    render();
    try {
      await apiPost('/api/access/dispatch', body);
      showToast('已设为「' + label + '」');
    } catch (err) {
      showToast(err.message || '修改失败');
    }
    state.busy = false;
    await load({ force: true });
  }

  // 切走过又点回「自定义」：直接恢复上次的规则，不用再跟 AI 聊；已经是自定义时再点才打开修改
  async function restoreSchedule(a) {
    state.busy = true;
    render();
    try {
      await apiPost('/api/access/restore-schedule', { account: a.id });
      showToast('已恢复自定义时段：' + a.lastSchedule + '。再次点击「自定义」可修改。');
    } catch (err) {
      showToast(err.message || '恢复失败');
    }
    state.busy = false;
    await load({ force: true });
  }

  view.addEventListener('click', function (e) {
    const timer = e.target.closest('[data-cron]');
    if (timer) return timerAction(timer);
    const permission = e.target.closest('[data-permission]');
    if (permission) return setPermission(permission);
    const edit = e.target.closest('[data-edit-prompt]');
    if (edit) {
      e.preventDefault(); // it sits in the summary and must not fold it
      const id = edit.getAttribute('data-edit-prompt');
      return askPrompt(id, state.data.prompts.find(function (p) { return p.id === id; }).title);
    }
    const custom = e.target.closest('[data-schedule]');
    if (custom) {
      const a = state.data.accounts.find(function (x) { return x.id === custom.getAttribute('data-schedule'); });
      if (!a.schedule && a.lastSchedule && !state.busy) return restoreSchedule(a);
      return askSchedule(a.id, accountName(state.data, a.id), a.schedule || '一直是「' + PERMISSION.find(function (p) { return p[0] === a.dispatch; })[1] + '」');
    }
    if (e.target.closest('.access-dispatch')) return;
    const acctToggle = e.target.closest('[data-acct-toggle]');
    if (acctToggle) {
      const key = 'acct-' + acctToggle.getAttribute('data-acct-toggle');
      if (!state.open.delete(key)) state.open.add(key);
      render();
      return;
    }
    const task = e.target.closest('[data-open-task]');
    if (task) return openTask(task.getAttribute('data-open-task'));
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const key = toggle.getAttribute('data-toggle');
      if (!state.open.delete(key)) state.open.add(key);
      render();
      return;
    }
    const way = e.target.closest('[data-outcome-view]');
    if (way) {
      if (way.getAttribute('data-outcome-view') === 'difficulty') state.open.add(BY_DIFFICULTY);
      else state.open.delete(BY_DIFFICULTY);
      render();
      return;
    }
    const more = e.target.closest('[data-show-all]');
    if (more) {
      state.open.add(more.getAttribute('data-show-all'));
      render();
    }
  });
  view.addEventListener('toggle', function (e) {
    const key = e.target.getAttribute && e.target.getAttribute('data-fold');
    if (!key) return;
    if (e.target.open) state.open.add(key);
    else state.open.delete(key);
  }, true);

  if (board) board.onRest = render;

  return { load: load, prefetch: prefetch, enter: enter, leave: leave, render: render, renderTopbar: renderTopbar, html: html, open: function (key) { state.open.add(key); } };
};

(window.HerdrPages = window.HerdrPages || {}).dispatch = (function (host) {
  const board = window.createBoardView({ esc: host.esc, showToast: host.showToast, apiGet: host.apiGet, apiPost: host.apiPost, scroller: host.scroller, dialog: host.dialog });
  const view = window.createDispatchView({
    board: board,
    scroller: host.scroller,
    esc: host.esc, formatClock: host.formatClock, showToast: host.showToast, apiGet: host.apiGet, apiPost: host.apiPost,
    renderAgentIcon: host.renderAgentIcon, topbar: host.topbar, isActive: function () { return host.isActive('dispatch'); },
    askSchedule: function (id, name, now) {
      return host.addAgent.ask({ body: { schedule: id }, preferred: id, draft: id, title: '自定义时间 · ' + name, now: now,
        label: '可派活时段', example: '工作日白天停用，晚上和周末自动',
        hint: '将在新窗口设定时段，如需调整也在该窗口操作。到点自动切换档位，不中断运行中的任务。' });
    },
    askPrompt: function (id, title) {
      return host.addAgent.ask({ body: { prompt: id }, draft: id, title: '改提示词 · ' + title,
        label: '修改要求', example: '写界面的活优先给 Claude，Kimi 只做查资料',
        hint: '将在新窗口展示改前改后，经同意后写入，如需调整也在该窗口操作。' });
    },
    openTask: host.openTask
  });
  return {
    prefetch: view.prefetch,
    pages: {
      dispatch: {
        topbar: function () { view.renderTopbar(true); },
        topbarClick: function (e) { if (e.target.closest('#topRefreshDispatchBtn')) view.load({ force: true }); },
        enter: view.enter,
        leave: view.leave,
        refresh: function () { return view.load({ force: true }); }
      }
    },
    onFocus: function () { if (host.isActive('dispatch')) view.load({ quiet: true }); }
  };
});
