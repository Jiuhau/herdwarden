// 一张流程图里的步骤怎么改、指针指着哪、箭头上写什么。全是纯算，不碰页面，单测直接叫它。
// steps 是 [{ ais: [{ account, minWeekly, levels, max }] }]：一步接一步，一步里几个就是并行。
'use strict';

window.BoardSteps = (function () {
  const LEVELS = [['easy', '简单'], ['normal', '普通'], ['hard', '难']];
  const BUILTIN = ['ui', 'reverse', 'other']; // 管家归类时先认编号，名字叫这个会归到内置那几类去
  const NAME_MAX = 12, NOTE_MAX = 60, WAS_MAX = 5, LANES_MAX = 12; // 和管家 src/dispatch-board.mjs 的 LANE_LIMITS 一样

  function copy(x) { return JSON.parse(JSON.stringify(x)); }
  function newAi(account) { return { account: account, minWeekly: 0, levels: LEVELS.map(function (l) { return l[0]; }), max: 0 }; }
  function aiOf(steps, account) {
    for (const s of steps) { const hit = s.ais.find(function (a) { return a.account === account; }); if (hit) return hit; }
    return null;
  }
  function stepOf(steps, account) { return steps.findIndex(function (s) { return s.ais.some(function (a) { return a.account === account; }); }); }

  /**
   * 把一个 AI 放到某处，返回新的一份，原来的不动。
   * to 是 { at: i } 单独成一步，插在原来的第 i 步前面，等于步数就是最后；{ with: i } 和原来的第 i 步并行；null 是从图里去掉。
   * 图里已经有它就只是挪位置，设过的条件留着；ai 只在图里没有它时用。挪空的那一步跟着没了。
   */
  function place(steps, ai, to) {
    const next = copy(steps), one = aiOf(next, ai.account) || copy(ai);
    const target = to && to.with !== undefined ? next[to.with] : null;
    const before = to && to.at !== undefined ? next[to.at] || null : null;
    const own = { ais: [one] };
    if (to && to.at !== undefined) next.splice(before ? next.indexOf(before) : next.length, 0, own);
    next.forEach(function (s) {
      if (s === own) return;
      if (s === target) { if (!s.ais.includes(one)) s.ais.push(one); return; }
      s.ais = s.ais.filter(function (a) { return a.account !== ai.account; });
    });
    return next.filter(function (s) { return s.ais.length; });
  }
  /** 节点菜单里的几个动作。做不了的（已经在最前之类）回 null，菜单照这个变灰。 */
  function act(steps, account, what) {
    const i = stepOf(steps, account);
    if (i < 0) return null;
    const alone = steps[i].ais.length === 1, ai = { account: account };
    if (what === 'out') return place(steps, ai, null);
    if (what === 'join') return i > 0 ? place(steps, ai, { with: i - 1 }) : null;
    if (what === 'split') return alone ? null : place(steps, ai, { at: i + 1 });
    const to = i + (what === 'back' ? 1 : -1); // 往前、往后挪的是整步，并行的几个一起走
    if (to < 0 || to >= steps.length) return null;
    const next = copy(steps);
    next.splice(to, 0, next.splice(i, 1)[0]);
    return next;
  }
  function same(a, b) {
    const shape = function (steps) { return JSON.stringify(steps.map(function (s) { return s.ais.map(function (x) { return x.account; }).sort(); })); };
    return shape(a) === shape(b);
  }

  /**
   * 指针在图上指着哪：落在某一步的框里就是和它并行，别处就近插成单独一步。
   * rects 是每一步的框，按先后排；across 是从左往右排。
   */
  function spotIn(rects, x, y, across) {
    const on = rects.findIndex(function (r) { return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; });
    if (on >= 0) return { with: on };
    return { at: rects.filter(function (r) { return across ? (r.left + r.right) / 2 < x : (r.top + r.bottom) / 2 < y; }).length };
  }

  /** 这一步什么时候往下走，按设置写实际的条件。level 是现在看的难度。 */
  function nextWhen(step, level) {
    const takes = step.ais.filter(function (a) { return a.levels.includes(level); });
    if (!takes.length) return '不接' + LEVELS.find(function (l) { return l[0] === level; })[1] + '的活，往下';
    const all = takes.length === 1 ? '' : '都';
    const words = takes.map(function (a) { return a.minWeekly + '|' + a.max; });
    if (words.some(function (w) { return w !== words[0]; })) return '都用不了就往下';
    const a = takes[0];
    return all + (a.minWeekly ? '剩不到 ' + a.minWeekly + '% ' : '没额度') + (a.max ? '或满 ' + a.max + ' 个' : '') + '就往下';
  }
  /** 一个 AI 设过的条件，没设过是空的。 */
  function limits(a) {
    const kinds = LEVELS.filter(function (l) { return a.levels.includes(l[0]); }).map(function (l) { return l[1]; });
    return [a.minWeekly ? '剩 ' + a.minWeekly + '% 以上' : '', kinds.length < LEVELS.length ? '只接' + kinds.join('、') : '', a.max ? '最多 ' + a.max + ' 个' : ''].filter(Boolean).join(' · ');
  }

  // ---- 标签 ----
  function plain(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function key(s) { return plain(s).replace(/ /g, '').toLowerCase(); }
  /** 名字和说明能不能用，能用回空，不能用回一句人话。id 是正在改的那个，新建不传。 */
  function badLane(lanes, name, note, id) {
    const text = plain(name), k = key(name);
    if (!text) return '名字还没写';
    if ([...text].length > NAME_MAX) return '名字最多 ' + NAME_MAX + ' 个字';
    if ([...plain(note)].length > NOTE_MAX) return '说明最多 ' + NOTE_MAX + ' 个字';
    if (!id && lanes.length >= LANES_MAX) return '最多 ' + LANES_MAX + ' 个标签';
    if (k !== id && BUILTIN.includes(k)) return '「' + text + '」是内置标签的代号，换个名字';
    const hit = lanes.find(function (l) { return l.id !== id && [l.id, l.name].concat(l.was || []).some(function (n) { return key(n) === k; }); });
    if (!hit) return '';
    return key(hit.name) === k ? '已经有叫「' + hit.name + '」的了' : '「' + hit.name + '」以前用过这个名字，换一个';
  }
  /** 新建，排在「其余的活」前面。 */
  function addLane(lanes, id, name, note) {
    const one = { id: id, name: plain(name), note: plain(note) };
    return lanes.filter(function (l) { return l.id !== 'other'; }).concat(one, lanes.filter(function (l) { return l.id === 'other'; }));
  }
  /** 改名、改说明。旧名字记下来，旧任务还认得。 */
  function editLane(lanes, id, name, note) {
    return lanes.map(function (l) {
      if (l.id !== id) return l;
      const next = Object.assign({}, l, { note: plain(note) }), to = plain(name);
      if (id === 'other' || to === l.name) return next;
      const was = (l.was || []).concat(l.name).filter(function (w, i, all) { return key(w) !== key(to) && all.findIndex(function (x) { return key(x) === key(w); }) === i; });
      next.name = to;
      if (was.length) next.was = was.slice(-WAS_MAX); else delete next.was;
      return next;
    });
  }

  return { LEVELS: LEVELS, NAME_MAX: NAME_MAX, NOTE_MAX: NOTE_MAX, WAS_MAX: WAS_MAX, LANES_MAX: LANES_MAX, newAi: newAi, aiOf: aiOf, stepOf: stepOf, place: place, act: act, same: same,
    spotIn: spotIn, nextWhen: nextWhen, limits: limits, badLane: badLane, addLane: addLane, editLane: editLane };
})();
