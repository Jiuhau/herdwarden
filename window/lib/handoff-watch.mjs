// 巡查照看交接：每一遍先看还没收场的交接，每种情形都有结局，不靠续窗里的 AI 记得。
//
//   已接手  旧窗没了→收场；旧窗还在→接着试关，关不掉过几分钟告诉用户原因；旧窗又收到输入→让续窗重新核对
//   没接手  两边都没了→收场；续窗没了→收场并让旧窗重新收到提醒；旧窗没了→收场并告诉用户；都在→催一次，再不接就告诉用户
//   欠着没移交的后台任务，调度恢复了就补；过期的分屏、临时窗、窗口身份登记和已经解决的告知清掉
//
// 不自动关没接手的任何一边。「没了」只有两种：面板连着几分钟都不在清单里，或面板里已经是另一个会话。
// 面板还在、只是没报出会话（Herdr 重启以后要等客户端恢复会话），算说不准：不收场、不关、不收分屏，
// 十分钟还说不准就告诉用户，满一天才收场，并留一条告知。
// 能不能关旧窗用接手那一份检查（successor-close.mjs 的 closeAccepted），这里不判断。
import { inheritTemporary } from '../bin/temporary-windows.mjs';
import { paneIdentity, reportedSessionId, sameWindow } from '../bin/window-identity.mjs';
import { sameSplit } from '../skills/handoff/scripts/leftover-panes.mjs';
import { closeAccepted, reapSplits, settleOwed } from '../skills/handoff/scripts/successor-close.mjs';
import { clearNotice, KINDS, notice, readableName } from './notices.mjs';
import { scriptArg } from './settings.mjs';

const MINUTE = 60_000, DAY = 86_400_000;
export const TIMES = {
  goneMs: 3 * MINUTE,        // 这么久都看不到才算没了
  nudgeMs: 5 * MINUTE,       // 发出请求这么久还没接，催一次
  tellMs: 5 * MINUTE,        // 催过这么久还没接、或旧窗这么久关不掉，告诉用户
  waitMs: 20 * MINUTE,       // 一直催不进去，最多等这么久也告诉用户
  recheckMs: 2 * MINUTE,     // 旧窗接手后又收到输入，提醒过续窗还没核对，隔这么久再提一次
  unsureMs: 10 * MINUTE,     // 认不准窗口里是谁，这么久以后告诉用户
  giveUpMs: 24 * 60 * MINUTE, // 一直认不准，这么久以后收场
  sweepMs: 60 * MINUTE,      // 登记多久清一次
  orphanMs: 10 * MINUTE,     // 旧窗没了的空终端，分出来这么久以后收
  drops: 40,                 // 窗口身份登记一遍最多清几份，剩下的下一遍接着
  closes: 2,                 // 一遍最多试关几个
};
const tool = 'node ' + scriptArg('skills/handoff/scripts/auto_handoff.mjs');
const RESTING = ['idle', 'done'];

/**
 * state 巡查自己的状态（会改）；write 记一条日志，只有类别和编号；deliver 往窗口里送话；
 * temporary 临时窗登记；identities 窗口身份登记；deps 换掉关窗、补移交的实现，测试用。
 */
export async function watchHandoffs({ herdr, links, state, now, sending, write, deliver, notices, temporary, identities, deps = {} }) {
  const broken = new Map(), bad = (pane, e) => broken.set(pane, e);
  const open = links.open(bad), debts = links.owed(bad), told = notices.all();
  const sweep = now - (state.handoffSweep ?? 0) >= TIMES.sweepMs;
  const memory = state.handoffs ??= {};
  if (!open.length && !debts.length && !told.length && !broken.size && !sweep) { state.handoffs = {}; return; }
  const panes = herdr('pane', 'list')?.result?.panes;
  if (!Array.isArray(panes) || !panes.length) return; // 正在重启或没回应，下一遍再看
  const byId = new Map(panes.map((pane) => [pane.pane_id, pane]));
  // live | gone | unknown。面板还在就只看它报出来的会话：没报出来的一律说不准，不拿终端号变了当证据
  const probe = (w) => {
    const pane = byId.get(w.paneId);
    if (!pane) return 'gone';
    const seat = paneIdentity(pane);
    if (!seat?.sessionId) return 'unknown';
    return sameWindow(seat, w) ? 'live' : seat.sessionId !== w.sessionId ? 'gone' : 'unknown';
  };
  const live = sending();
  const kept = {}; // 这一遍还用得上的记忆，别的丢掉
  const remember = (key) => (kept[key] = memory[key] ?? {});
  /** live | gone（确认没了）| wait（刚看不到，再等等）| unsure */
  const look = (mem, side, w) => {
    const position = probe(w);
    if (position !== 'gone') { delete mem[side]; return position === 'live' ? 'live' : 'unsure'; }
    mem[side] ??= now;
    return now - mem[side] >= TIMES.goneMs ? 'gone' : 'wait';
  };
  const log = (row, w) => write({ client: w.client, session: w.sessionId, pane: w.paneId, what: 'handoff', ...row });
  // 送到了，或者可能已经送到：不再重发同一条
  const reached = (sent) => sent?.how === 'woke' || /没核实到|可能已送出/.test(sent?.detail ?? '');
  let closes = 0;

  const titleOf = (paneId) => byId.get(paneId)?.terminal_title_stripped?.trim() || '';
  async function follow({ pane, link, request, state: stage, at }) {
    const { from, to } = request, mem = remember(`${pane}/${to.sessionId}`), key = `handoff/${pane}`;
    const title = probe(from) === 'gone' ? '' : titleOf(pane); // 面板已经给了别的窗口的，那个标题不是它的
    const where = `${title ? `旧窗「${title}」` : `「${request.name}」的旧窗`}（面板 ${pane}）`, next = `续窗「${request.name}」（面板 ${to.paneId}）`;
    const act = (why) => { // 只记录模式：每种情形记一条本来会做什么
      if (live) return true;
      if (mem.would !== why) { mem.would = why; log({ kind: 'would', how: why }, from); }
      return false;
    };
    const tell = (kind, w, text, action = kind, uncertain) => {
      if (!live) return;
      const name = w === from ? title || request.name : request.name;
      const details = { oldName: title, nextName: request.name, uncertain, handoff: request.handoff };
      notice(key + (kind === 'handoff-lost' ? '/lost' : ''), { kind, text, window: w, name, action, details }, notices);
    };
    // 送不进去时每一遍都会再试，结果变了才记日志
    const delivered = (how, result) => { if (mem[how] === result) return; mem[how] = result; log({ kind: 'sent', how, result }, to); };
    // 每一遍都可能走到的，只在头一次记日志
    const first = (why) => { if (mem.logged === why) return false; mem.logged = why; return true; };
    const old = look(mem, 'old', from), successor = look(mem, 'next', to);
    if (old === 'wait' || successor === 'wait') return;
    const finish = (why) => { links.settle(pane); clearNotice(key, notices); log({ kind: 'settled', why }, from); };
    // 让旧窗重新收到提醒：换一个批次，之前「说过了」的不算
    const remind = () => {
      const session = state.sessions?.[`${from.client}/${from.sessionId}`];
      if (session) { session.epoch = (session.epoch ?? 0) + 1; delete session.detected; delete session.handled; delete session.missed; }
    };

    // 有一边说不准就先放着。例外：接了手、旧窗确定没了，这次交接已经有结局
    if ([old, successor].includes('unsure') && !(stage === 'accepted' && old === 'gone')) {
      mem.unsure ??= now;
      const who = [...(old === 'unsure' ? [where] : []), ...(successor === 'unsure' ? [next] : [])].join('和');
      const taken = stage === 'accepted' ? '续窗已经接手' : '续窗还没接手';
      if (now - mem.unsure >= TIMES.giveUpMs) {
        if (!act('settle')) return;
        finish('unsure');
        if (stage !== 'accepted') remind();
        return tell('handoff-lost', from, `${who}一整天都认不准是不是原来那个会话，这次交接（${taken}）不再照看，哪个窗口都没关。交接正文还在：${request.handoff}。要接着做，在还能用的那个窗口里说一声；用不着的窗口让任意窗口关掉。`, 'lost');
      }
      if (now - mem.unsure < TIMES.unsureMs) return;
      if (first('unsure')) log({ kind: 'skip', why: 'unsure' }, from);
      mem.unsureTold = true;
      return tell('handoff-unsure', from, `${who}的面板还在，但认不准里面是不是原来那个会话（Herdr 重启过、或客户端退出了会这样）。${taken}，程序先停手，不关窗也不作废这次交接。到面板里看一眼，把原来的会话恢复出来就会自动接着办。`, 'handoff-unsure', [old === 'unsure' && readableName(title, from, '原来的窗口'),
        successor === 'unsure' && readableName(request.name, to, '接手的新窗口')].filter(Boolean).join('和'));
    }
    if (mem.unsureTold && live) clearNotice(key, notices);
    if (mem.unsure) for (const field of ['unsure', 'unsureTold', 'logged']) delete mem[field];

    if (stage === 'accepted') {
      if (old === 'gone') {
        if (!act('settle')) return;
        finish('closed');
        if (successor === 'unsure') return;
        try { await (deps.reap ?? reapSplits)({ links, from, keep: [from.paneId, to.paneId], herdr }); } catch { /* 收不掉的留着登记 */ }
        return;
      }
      if (successor === 'gone') {
        if (first('successor-gone')) log({ kind: 'skip', why: 'successor-gone' }, from);
        if (links.follow(to, probe).sessionId !== to.sessionId)
          return tell('handoff-open', from, `接手${where}的续窗后来自己也换过窗，${where}不会再自动关。活已经在新窗口里接着做，用不着旧窗就让任意窗口把它关掉。`, 'close');
        return tell('handoff-lost', from, `${next}接手以后不在了，${where}还开着，它手上的活可能没人做。要接着做，在旧窗里说一声让它重新交接；不要了就让任意窗口把它关掉。`, 'lost-next');
      }
      if (old !== 'live' || successor !== 'live' || closes >= TIMES.closes || !act('close')) return;
      closes++;
      const result = await (deps.closeAccepted ?? closeAccepted)(links, pane, { herdr });
      if (result.state === 'closed') { clearNotice(key, notices); log({ kind: 'sent', how: 'close', result: 'closed' }, from); return; }
      if (result.state === 'busy') return;
      // 旧窗答完了才提醒，答的这会儿续窗去核对也会被拒。没核对就隔几分钟再提，提到告诉用户为止
      if (result.state === 'input' && result.ready) {
        if (mem.asked !== result.mark) { mem.asked = result.mark; mem.asks = 0; delete mem.askedAt; delete mem.askedLast; }
        if (!mem.asks || now - mem.askedAt < TIMES.tellMs && now - mem.askedLast >= TIMES.recheckMs) {
          const text = `${where}在你接手以后又收到输入。先运行 ${tool} receive ${pane}，把新的那几条核对完，再执行它返回的 accept 命令，旧窗才会关掉。`;
          const sent = await deliver({ client: to.client, sessionId: to.sessionId, text, key: `handoff/input/${pane}/${result.mark}/${mem.asks + 1}`, whenBusy: 'queue' });
          if (reached(sent)) { mem.asks++; mem.askedAt ??= now; mem.askedLast = now; }
          delivered('recheck', sent?.how);
        }
      }
      mem.waiting ??= now;
      const reason = result.state !== 'input' ? result.reason :
        '旧窗接手后又收到输入，' + (result.ready ? '在等续窗重新核对' : '它还在回答，答完会提醒续窗去核对');
      if (now - mem.waiting < TIMES.tellMs) return;
      if (first('open')) log({ kind: 'skip', why: 'still-open' }, from);
      if (result.manualClose) return tell('handoff-open', from, `${next}已经接手，${where}还没关掉：${reason}。请先确认旧窗没有后台任务或子代理。`, null);
      return tell('handoff-open', from, `${next}已经接手，${where}还没关掉：${reason}。条件满足了会自动关，不用管；想马上关就处理掉这个原因，或让任意窗口把它关掉。`, null);
    }

    if (old === 'gone') {
      if (!act('settle')) return;
      finish(successor === 'gone' ? 'both-gone' : 'old-gone');
      if (successor !== 'gone' && temporary) inheritTemporary(temporary, links, to, (w) => probe(w) === 'gone');
      if (successor !== 'gone') tell('handoff-lost', to, `${where}没等${next}接手就关了。交接正文还在：${request.handoff}。旧窗名下要是有后台任务，让续窗用「接管」接过来。`, 'lost-old');
      return;
    }
    if (successor === 'gone') {
      if (!act('settle')) return;
      finish('successor-gone');
      remind();
      return tell('handoff-lost', from, `${next}没接手就不在了，这次交接作废，${where}还开着。它上下文还在线上的话会再收到提醒，重新交接。`, null);
    }

    // 两边都在，还没接手
    const waited = now - at;
    if (stage === 'sending') { // 首句没投成，要旧窗自己重跑或续投，催续窗没用
      if (waited < TIMES.waitMs) return;
      if (first('sending')) log({ kind: 'skip', why: 'not-delivered' }, from);
      // 旧版留下的没有核对记录，续投会被拒
      return tell('handoff-failed', from, request.review
        ? `${where}开出了${next}，但读交接的那句话没投成，两个窗口都留着。到旧窗里说一句「接着交接」，它会用原来那个窗口补投。`
        : `${where}开出了${next}，但这次交接是旧版程序发起的，接不下去了，两个窗口都留着。先把续窗关掉，再到旧窗里说「重新交接」。`, request.review ? 'handoff-failed' : 'restart');
    }
    const resting = successor === 'live' && RESTING.includes(byId.get(to.paneId).agent_status);
    if (waited >= TIMES.nudgeMs && resting && !mem.nudged && act('nudge')) {
      const sent = await deliver({ client: to.client, sessionId: to.sessionId, key: `handoff/nudge/${pane}/${to.sessionId}`,
        text: `你还没接手${where}的交接。现在运行 ${tool} receive ${pane}，读完正文并核对后执行它返回的 accept 命令。接手由你自己确认，不用问用户；接不了就把报错原样告诉用户。` });
      if (reached(sent)) mem.nudged = now;
      delivered('nudge', sent?.how);
    }
    if (mem.nudged ? now - mem.nudged >= TIMES.tellMs : waited >= TIMES.waitMs) {
      if (first('waiting')) log({ kind: 'skip', why: 'not-accepted' }, to);
      return tell('handoff-waiting', to, `${next}${Math.round(waited / MINUTE)} 分钟了还没接手${where}的活${mem.nudged ? '，催过一次也没动静' : resting ? '，催它的话也送不进去' : ''}。两个窗口都留着，不会自动关。到续窗里看一眼它停在哪；不想等就在旧窗里说「撤回交接」。`);
    }
  }

  // 读坏的那份跳过，别的照常看
  for (const [pane, e] of broken) {
    const mem = remember('broken/' + pane);
    if (!mem.logged) { mem.logged = true; write({ kind: 'error', step: 'handoff-record', pane, category: 'other', code: String(e.code ?? e.name).slice(0, 60) }); }
    if (live) notice('handoff-broken/' + pane, { kind: 'handoff-broken', window: { paneId: pane }, name: titleOf(pane),
      text: `面板 ${pane}${titleOf(pane) && `（现在是「${titleOf(pane)}」）`}的交接记录读不出来，这次交接要你看一眼。记录在 ${links.root}，文件名以 ${encodeURIComponent(pane)} 开头。两个窗口都没动；确认活在哪个窗口里接着做以后，把坏的那个文件删掉。` }, notices);
  }
  for (const item of open) {
    if (links.locked(item.pane)) { remember(`${item.pane}/${item.request.to.sessionId}`); continue; } // 正在办
    try { await follow(item); }
    catch (e) { write({ kind: 'error', step: 'handoff', pane: item.pane, session: item.request.from.sessionId, category: 'other', code: String(e.code ?? e.name).slice(0, 60) }); }
  }

  if (live) for (const debt of debts) {
    if (links.locked(debt.pane)) continue;
    try {
      const result = (deps.settleOwed ?? settleOwed)(links, debt, { probe });
      if (result.state === 'moved') log({ kind: 'sent', how: 'tasks', moved: result.moved }, debt.to);
    } catch { /* 归属对不上的留着，owed 查得到 */ }
  }

  // 告知：说的是「现在还怎样」的，事情过去了就撤。发生过一次的那种自己会过期
  if (live) for (const record of told) {
    if (KINDS[record.kind].event && record.kind !== 'close-kept') continue;
    if (record.kind === 'handoff-broken') { if (!broken.has(record.key.slice('handoff-broken/'.length))) clearNotice(record.key, notices); continue; }
    const pane = /^handoff\/(w\w+:p\w+)$/.exec(record.key)?.[1];
    if (pane && record.kind !== 'handoff-failed' && !open.some((item) => item.pane === pane)) { clearNotice(record.key, notices); continue; }
    if (pane && record.kind !== 'handoff-failed') continue;
    const w = record.window, mem = remember('notice/' + record.id);
    // 没有会话编号的是停在启动提示上的新窗：会话出来了就是点过了
    if (w?.sessionId ? look(mem, 'gone', w) === 'gone' : w && (byId.get(w.paneId)?.agent_session?.value || !byId.has(w.paneId) && now - (mem.gone ??= now) >= TIMES.goneMs))
      clearNotice(record.key, notices);
  }
  state.handoffs = kept;

  if (live && sweep) {
    state.handoffSweep = now;
    // 清单里没有的再单独问一次才算不在
    const absent = (id) => {
      if (byId.has(id)) return false;
      try { herdr('pane', 'get', id); return false; } catch (e) { return e.code === 'pane_not_found' || e.herdr?.code === 'pane_not_found'; }
    };
    let dropped = 0;
    // 客户端没起来、旧窗又已经不在的空终端，没有哪次接手会再来收：按收空窗那一份查过再关
    const orphans = new Map(); // 旧会话 → { from, panes }
    for (const { from, entry } of links.allSplits()) {
      if (now - entry.at < TIMES.orphanMs || entry.sent || entry.sessionId || byId.get(entry.paneId)?.terminal_id !== entry.terminalId) continue;
      if (panes.some((p) => p.agent_session?.value === from.sessionId || reportedSessionId(p) === from.sessionId || p.terminal_id === from.terminalId)) continue;
      if (open.some(({ request }) => request.to.paneId === entry.paneId)) continue;
      if (!orphans.has(from.sessionId)) orphans.set(from.sessionId, { from, ids: [] });
      orphans.get(from.sessionId).ids.push(entry.paneId);
    }
    for (const { from, ids } of orphans.values()) {
      const keep = links.splits(from).map((entry) => entry.paneId).filter((id) => !ids.includes(id));
      try {
        const result = await (deps.reap ?? reapSplits)({ links, from, keep, herdr });
        for (const pane of result?.closed ?? []) write({ kind: 'sent', what: 'handoff', how: 'leftover', pane });
      } catch { /* 收不掉的留着登记，下一遍再看 */ }
    }
    for (const { from, entry } of links.allSplits()) {
      if (now - entry.at < DAY) continue;
      // 面板号被别的窗口用了的，多等几天再清
      const other = byId.has(entry.paneId) && now - entry.at > 7 * DAY && !sameSplit({ ...entry }, paneIdentity(byId.get(entry.paneId)), from);
      if (other || absent(entry.paneId)) { links.dropSplit(from, entry); dropped++; }
    }
    for (const record of temporary?.list?.() ?? []) {
      if (now - (record.closedAt ?? record.at) >= DAY && absent(record.window.paneId)) { temporary.remove(record.window.paneId); dropped++; }
    }
    // 窗口身份登记：面板不在了，或面板里已经是另一个会话。角色丢了补不回来，所以隔一小时两次都这样才清；正在交接、还欠着任务的不清
    const busy = new Set([...open.flatMap(({ request }) => [request.from, request.to]), ...debts.map((debt) => debt.to)].map((w) => w.paneId).concat(debts.map((debt) => debt.pane)));
    const gone = {}, before = state.identityGone ?? {};
    let more = 0, cleared = 0, doubts = 0;
    for (const record of identities?.list?.() ?? []) {
      const { paneId, sessionId } = record.window, key = `${paneId}/${sessionId}`;
      const seat = byId.has(paneId) && paneIdentity(byId.get(paneId));
      if (now - record.at < DAY || busy.has(paneId) || broken.has(paneId) || (byId.has(paneId) && (!seat?.sessionId || seat.sessionId === sessionId))) continue;
      gone[key] = before[key] ?? now;
      if (now - gone[key] < TIMES.sweepMs) continue;
      if (cleared >= TIMES.drops) { more++; continue; }
      if (!byId.has(paneId) && !absent(paneId)) { if (++doubts >= 3) break; continue; } // Herdr 答不上来就别一个个等超时
      if (identities.remove(record)) cleared++;
      delete gone[key];
    }
    state.identityGone = gone;
    if (more) state.handoffSweep = now - TIMES.sweepMs;
    dropped += cleared;
    if (dropped) write({ kind: 'swept', what: 'handoff', count: dropped });
  }
}
