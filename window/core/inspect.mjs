// 一个窗口现在能不能关：全仓只有这一份检查。输出风险清单，算不算数由调用方的策略（policy.mjs）决定。
//
// 类别 kind：
//   identity         窗口身份变了，任何策略都不能忽略
//   focused          正被聚焦，或焦点无法核实
//   draft            输入框（或命令行）里有字
//   busy             在干活、等审批、本轮没确认结束，或两次读数之间状态变了
//   process          有后台进程          process-query    后台进程查不了或认不出
//   tasks            有后台任务          scheduler-query  后台任务查不了
//   unreported       有没交接或没签收的回报
//   used             对话过（只有「必须从没对话过」的策略才看）
//   startup-prompt   无会话编号的客户端停在启动提示上
//   unverified       其他核不准的，包括读不到
// 进程、任务和回报这几类另带 items：具体是哪几个。进程记它那一棵最上面的后台进程「编号@启动时间」，之后起的子进程还是这一项。
// 整个查不了、数不出来的记 '?'。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { paneIdentity, sameWindow } from '../bin/window-identity.mjs';
import { agentOf, unsupported } from '../../src/agents/index.mjs';
import { agyCacheDir } from '../bin/agents-registry.mjs';
import { blankSession } from '../bin/blank-session.mjs';
import { verifiedSharedCodexProcess } from '../bin/codex-native-handoff.mjs';
import { nativeSample } from '../bin/native-turn.mjs';
import { inOnePass } from '../hooks/dispatch-reports.mjs';
import { ledgerRow } from '../bin/task-ledger.mjs';
import { withNativeIdle } from '../bin/dispatch-native-idle.mjs';
import { emptyPrompt, inspectEditor, offersInterrupt, visibleScreen } from '../bin/dispatch-readiness.mjs';
import { schedulerCall } from '../bin/scheduler-transfer.mjs';
import { detectStartupPrompt } from '../lib/startup-guard.mjs';
import { emptyShell, inspectProcessTree, ownProcesses, shellProcesses, windowsProcessTree } from './processes.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const RESTING = ['idle', 'done'];
const SHELL_NAME = /^(?:pwsh|powershell|cmd)\.exe$/i;
// 空命令行的最后一行：默认的 PS 路径>，或以时钟结尾的主题提示符。后面敲了字就两样都对不上。
const SHELL_PROMPT = /^(?:PS )?[A-Z]:\\[^>\r\n]*>\s*$|\s\d{1,2}:\d{2}:\d{2}$/i;
// 后台任务到了这些状态就不再占着窗口；还没取件的照样算
const SETTLED = ['done', 'stopped', 'merged', 'refused', 'quota', 'crashed', 'failed', 'unclear', 'taken-over'];

export const paneGone = e => e?.code === 'pane_not_found' || e?.herdr?.code === 'pane_not_found';

/** 读一个面板。已经不在返回 null，其余错误照抛。 */
export function readPane(herdr, id) {
  try {
    const raw = herdr('pane', 'get', id)?.result?.pane;
    if (!raw || raw.pane_id !== id) throw Error('面板回执不完整');
    return raw;
  } catch (e) { if (paneGone(e)) return null; throw e; }
}

/** 还是不是同一个窗口：终端、标签、会话都一样；没有会话的看面板、工作区和客户端。 */
export const sameTarget = (a, b) => Boolean(a && b && a.terminalId === b.terminalId && a.tabId === b.tabId &&
  (sameWindow(a, b) || !a.sessionId && !b.sessionId && a.paneId === b.paneId && a.workspaceId === b.workspaceId && a.client === b.client));

const editorKind = text => /草稿/.test(text) ? 'draft' : /仍在工作|等待|执行|尚未/.test(text) ? 'busy' : 'unverified';
const processKey = p => p.pid + '@' + JSON.stringify(p.created ?? null);
const processKinds = found => [...(!found || found.workloads.some(p => p.unreadable) ? ['process-query'] : []),
  ...(found?.workloads.some(p => !p.unreadable) ? ['process'] : [])];

// 查出进程以后隔这么久再查一遍。状态栏、钩子起的小进程不到一秒就没，两遍都在（编号加启动时间）的才算。
export const CONFIRM_MS = 1700;
// 比这年轻的进程不记进两遍对比的读数里，否则转眼就没的小进程会让状态看着在变。
const PASSING_MS = 3000;
const block = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const settledRoots = roots => roots?.filter(root => {
  const born = Number(/\d+/.exec(Array.isArray(root) ? root[1] : '')?.[0]);
  return !born || Date.now() - born >= PASSING_MS;
}) ?? null;

/**
 * 每个 probe(list) 查一个窗口的进程树。一起查的几个共用进程清单、只等一次；一个进程都没查出来的不等。
 * 返回和 probes 对应的 { found } 或 { failure }；第二遍查不了的按查不了算。
 */
export function lastingProcesses(probes, { list, pause = block }) {
  const round = which => {
    let snapshot, taken = false;
    const shared = roots => { if (!taken) { snapshot = probes.length === 1 && roots ? list(roots) : list(); taken = true; } return snapshot; };
    return which.map(probe => {
      try {
        const found = probe(shared);
        const born = new Map(found?.workloads.length ? shared()?.map(p => [p.ProcessId, p.CreationDate]) : []);
        return { found, keys: found?.workloads.map(p => p.pid + '@' + (p.created ?? born.get(p.pid))) };
      } catch (failure) { return { failure }; }
    });
  };
  const first = round(probes), again = first.flatMap((one, i) => one.found?.workloads.length ? [i] : []);
  if (!again.length) return first;
  pause(CONFIRM_MS);
  round(again.map(i => probes[i])).forEach((second, n) => {
    const i = again[n], before = new Set(first[i].keys);
    first[i] = second.found ? { found: { ...second.found, workloads: second.found.workloads.filter((_, k) => before.has(second.keys[k])) } } : second;
  });
  return first;
}

const parentTasks = session => schedulerCall(['list', '--parent', session]);

/** 一次性的面板清单：第一次要用时才取，同一遍检查里只取一次。读不到给 null。 */
export function paneList(herdr) {
  let panes;
  return () => {
    if (panes === undefined) {
      try { panes = herdr('pane', 'list')?.result?.panes ?? null; } catch { panes = null; }
    }
    return panes;
  };
}

// 确定不在了才算：面板没了或里面已是别的窗口，而且会话没有挪到别的面板。清单读不到、是空的、认不出的都不算。
function windowGone(w, panes) {
  const list = panes();
  if (!w || !list?.length || list.some(p => paneIdentity(p)?.sessionId === w.sessionId)) return false;
  const at = list.find(p => p.pane_id === w.paneId);
  if (!at) return true;
  const now = paneIdentity(at);
  return Boolean(now && (now.sessionId ? !sameWindow(now, w) : now.terminalId !== w.terminalId));
}

// 开窗时是不是当临时窗口开的。启动记录读不到的按不是算。
function temporaryLaunch(task) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(path.dirname(task), '启动状态.json'), 'utf8'));
    return j.temporary === true && j.independent === true && path.relative(j.task, task) === '';
  } catch { return false; }
}

/**
 * 独立窗口的活（约定了回传、没有台账行）还欠什么，了结了返回 null。
 * 最后一次是 done 且签收了就了结；本窗开的临时窗口没交过结果、又确定不在了，也了结。
 */
export function independentOwed(store, binding, panes) {
  const last = store.latest(binding.task), taken = Boolean(last) && store.wasTaken(binding.task, last.id);
  if (last?.disposition === 'done') return taken ? null : '结果交了还没取';
  if (last?.disposition === 'wait') return taken ? '对方在等拍板，还没交最终结果' : '对方提了问题，还没取';
  return temporaryLaunch(binding.task) && windowGone(store.reporterOf(binding), panes) ? null : '还在等它交结果';
}

/**
 * 主窗名下这条任务是不是已经了结。旧任务：台账写了已关，回报也都取走了。
 * 独立窗口的看 independentOwed，要带 panes（paneList）。
 */
export function settledTask(store, binding, owner, panes) {
  if (binding.returnReporter) return !independentOwed(store, binding, panes);
  return closedRow(ledgerRow(binding)) && !store.list(binding.task, { ...owner, verified: true }, () => 'live').length;
}
export const closedRow = row => /已关|已退出/.test(row?.[4] || '');

/**
 * 面板下面在跑什么：{ roots, workloads }，查不清返回 null。
 * agySince：自己写空闲快照的（window.quiet）必须有这之后写的；own：不算本进程这一支；bare：没有客户端的面板只能是空的 PowerShell，有客户端的不许退回去当命令行看。
 */
export function windowProcesses(raw, w, { herdr, list, agySince, own, bare }) {
  const info = herdr('pane', 'process-info', '--pane', w.paneId)?.result?.process_info;
  if (!info || info.pane_id !== w.paneId) return null;
  // 还没有会话编号的一次都没对话过，也就没有运行快照可查，只看下面的进程树。
  const quiet = agentOf(w.client).window?.quiet;
  if (agySince !== undefined && quiet && w.sessionId) {
    const status = quiet({ cacheDir: agyCacheDir, sessionId: w.sessionId, since: agySince, turnAt: nativeSample(w)?.at });
    if (typeof status === 'string') throw Object.assign(Error(status), { code: 'MISSING_IDLE_EVIDENCE' });
    if (status !== true) return null;
  }
  const shared = verifiedSharedCodexProcess({ pane: raw, processInfo: info });
  const all = list([info.shell_pid, ...(shared ? [shared.serverPid, shared.wrapperPid] : [])]);
  if (!all) return null;
  const skip = own ? ownProcesses(all) : undefined;
  if (shared) {
    // Shared Codex can have a detached server. The TUI and server are verified
    // siblings, but their children still have to be checked for user workloads.
    const foreground = [{ pid: shared.tuiPid }, { pid: shared.serverPid }];
    const tree = all.map(p => p.ProcessId === shared.serverPid && shared.detached ? { ...p, ParentProcessId: shared.wrapperPid } : p);
    return inspectProcessTree({ ...info, foreground_processes: foreground }, tree, { skip });
  }
  if (bare && !w.client) return emptyShell(info, all);
  const found = inspectProcessTree(info, all, { skip });
  if (found || w.sessionId || bare) return found;
  return SHELL_NAME.test(all.find(p => p.ProcessId === info.shell_pid)?.Name ?? '') ? shellProcesses(info, all) : null;
}

/**
 * @param {object} deps herdr 必填；store 给了才查旧派活的回报；其余是读屏、读记录、查任务和查进程的实现，测试时替换。
 *   processes 返回 undefined 表示这个面板它不管，照常查
 */
export function createInspector({ herdr, store, sleep = wait, screen = visibleScreen, editor = inspectEditor,
  nativeIdle = agent => withNativeIdle(agent, { read: screen }), sample = nativeSample, blank = blankSession,
  tasks = parentTasks, list = windowsProcessTree, processes, lastRequest = () => null, pause }) {
  const collector = (w, policy) => {
    const risks = [], ignore = new Set(policy.ignore);
    return { risks, add: (kind, text, items) => { if (!ignore.has(kind) || kind === 'identity') risks.push({ kind, text, ...(items && { items }) }); } };
  };
  const finish = (view, risks) => ({ ...view, risks, reasons: risks.map(r => r.text), kinds: [...new Set(risks.map(r => r.kind))] });

  /** 快的一半：身份、焦点、状态、输入框、本轮结束没有。只读面板和会话记录。 */
  function look(w, policy = {}) {
    const { risks, add } = collector(w, policy);
    const view = { pane: w.paneId, name: w.paneId };
    const raw = readPane(herdr, w.paneId);
    if (!raw) { add('identity', '面板已经不在'); return finish({ ...view, gone: true }, risks); }
    Object.assign(view, { name: raw.terminal_title_stripped || raw.title || w.paneId, status: raw.agent_status, focused: raw.focused, raw });
    const live = paneIdentity(raw);
    if (!sameTarget(live, w) || !live.sessionId && raw.agent_session?.value) { add('identity', '窗口身份变化'); return finish(view, risks); }
    let agent;
    if (w.client) {
      try { agent = herdr('agent', 'get', w.paneId)?.result?.agent; }
      catch (e) { add('unverified', '客户端状态读不到：' + e.message); return finish({ ...view, failure: e, mark: digest(null) }, risks); }
      if (!sameTarget(paneIdentity(agent), w)) { add('identity', '客户端身份变化或无法核实'); return finish(view, risks); }
    }
    if (raw.focused !== false || policy.strict && agent && agent.focused !== false) add('focused', '正被聚焦或焦点无法核实');
    // 两处焦点读数对不上时，谁也不能当准
    if (policy.strict && agent && agent.focused !== raw.focused) view.focused = null;
    const notResting = allowed => {
      const odd = [raw.agent_status, ...(agent ? [agent.agent_status] : [])].filter(s => !allowed.includes(s));
      return odd.length ? odd[0] ?? '读不到' : null;
    };
    try { if (!policy.during) state(); }
    catch (e) { view.failure = e; add('unverified', '窗口状态读不到：' + e.message); }
    view.mark = digest([w.terminalId, w.sessionId, view.mark ?? null]);
    return finish(view, risks);

    function state() {
      if (w.sessionId) {
        if (!policy.untalked) agent = nativeIdle(agent);
        const seen = editor(agent, screen);
        Object.assign(view, { agent, status: agent.agent_status, composer: seen.composer });
        if (seen.composer === 'draft') add('draft', '输入框有草稿');
        else if (seen.blocker) add(editorKind(seen.blocker), seen.blocker);
        else if (policy.strict && !['empty', 'retry'].includes(seen.composer)) add('unverified', '输入框无法核实为空');
        const odd = policy.strict && !agent.native_idle && notResting(RESTING);
        if (odd) add('busy', '不是空闲：状态为 ' + odd);
        if (!policy.untalked && !Number.isSafeInteger(agent.state_change_seq)) add('unverified', '窗口状态序号无法核实');
        if (policy.untalked) {
          const kind = blank(w);
          if (kind === 'used') add('used', '已经对话过');
          else if (!['blank', 'bootstrap'].includes(kind)) add('unverified', '无法核实从没对话过');
          view.mark = [kind, raw.agent_status, agent.agent_status];
        } else {
          const turn = sample(w);
          Object.assign(view, { turn: turn?.outcome, turnId: turn?.id });
          view.ended = Boolean(turn?.ended);
          // 从没对话过的会话没有「结束」可言，有正面证据才算空窗。
          if (!turn?.ended && blank(w) !== 'blank') add('busy', '原生会话尚未确认结束');
          view.mark = [turn?.id];
        }
        view.mark.push(agent.state_change_seq, agent.completion_seq, seen.composer);
      } else {
        const odd = notResting([...RESTING, 'unknown', ...(policy.strict && w.client ? [] : [undefined])]);
        if (odd) add('busy', '不是空闲：状态为 ' + odd);
        if (w.client) {
          const text = screen(w.paneId);
          // 停在启动提示上的，用户可能正要点。没有会话编号就没有对话正文，提示字样不会认错。
          if (detectStartupPrompt(text)) add('startup-prompt', '停在启动提示上');
          else if (offersInterrupt(w.client, text)) add('busy', '正在生成');
          else if (!emptyPrompt(w.client, text)) add('unverified', '输入框无法核实为空');
          view.mark = [raw.agent_status, agent.agent_status, agent.state_change_seq, agent.completion_seq];
        } else if (policy.shellLine) {
          const line = String(screen(w.paneId) ?? '').trimEnd().split('\n').at(-1);
          if (!SHELL_PROMPT.test(line)) add('draft', '命令行里有输入或无法核实');
          view.mark = [line];
        }
      }
    }
  }

  const probe = (w, raw, policy) => snapshot => {
    const given = processes?.(raw, w);
    return given !== undefined ? given : windowProcesses(raw, w, { herdr, list: snapshot, agySince: policy.agySince, own: policy.during, bare: policy.shellLine });
  };

  /** 慢的一半：后台进程、后台任务、旧派活的回报。scanned 是和别的窗口一起查好的进程。 */
  function work(w, raw, policy = {}, scanned = lastingProcesses([probe(w, raw, policy)], { list, pause })[0]) {
    const { risks, add } = collector(w, policy);
    const { found, failure } = scanned; // 查不成算查不了
    // 没写它的进程长什么样，它自己的程序和自带的服务也会被算进来
    const strange = agentOf(w.client).id && !agentOf(w.client).window?.process ? `（${unsupported(w.client, '认自己的进程')}，可能只是它自带的服务）` : '';
    for (const kind of processKinds(found)) {
      const hit = (found?.workloads ?? []).filter(p => (kind === 'process') === !p.unreadable);
      if (failure?.code === 'MISSING_IDLE_EVIDENCE') {
        add(kind, failure.message, ['?']);
        continue;
      }
      add(kind, (kind === 'process' ? '还有后台进程：' : '后台进程无法确认：') + (hit.map(p => p.name || p.pid).join(', ') || '未知') + strange,
        hit.length ? [...new Set(hit.map(p => processKey(p.top ?? p)))] : ['?']);
    }
    let request;
    if (w.sessionId) {
      let listed;
      try { listed = tasks(w.sessionId); } catch (e) { listed = { ok: false, reason: e.message }; }
      if (!listed?.ok || !Array.isArray(listed.value)) add('scheduler-query', '后台任务无法核实：' + (listed?.reason || '未知'));
      else for (const t of listed.value) if (policy.anyTask || t.unread || !SETTLED.includes(t.status?.code)) {
        add('tasks', '后台任务：' + (t.name ?? t.id) + '（' + (t.status?.label || t.status?.code || '未知') + '，未读 ' + (t.unread ?? '未知') + '）',
          [String(t.id ?? t.name)]);
      }
      try { request = lastRequest(w)?.slice(0, 500); } catch { add('unverified', '会话内容无法核实'); }
    }
    const panes = paneList(herdr);
    const reports = t => {
      const b = store.binding(t);
      if (!b) return;
      // 归属链走不到本窗的不用问 Herdr
      const owner = store.mayOwn?.(b, w) === false ? null : store.ownerOf(b);
      if (b.returnReporter) {
        const owed = sameWindow(owner, w) && independentOwed(store, b, panes);
        if (owed) add('unreported', owed + '：' + t, [t]);
        return;
      }
      const row = ledgerRow(b), last = store.latest(t);
      const mine = sameWindow(owner, w) && !(policy.settledReports && settledTask(store, b, owner)) || row?.[1] === w.paneId && !closedRow(row);
      if (mine && (!closedRow(row) || !last || last.disposition !== 'done' || !store.wasTaken(t, last.id)))
        add('unreported', '未交接或未签收任务：' + t + '（' + (row?.[4] || last?.disposition || '未知') + '）', [t]);
    };
    // 登记坏一条不能让所有窗口都关不掉：算核不准，由用户决定
    let known = [];
    try { known = store ? store.tasks() : []; } catch (e) { add('unverified', '派活登记读不了：' + e.message); }
    const each = () => { for (const t of known) try { reports(t); } catch (e) { add('unverified', '派活登记读不了：' + t + '（' + e.message + '）'); } };
    inOnePass(store, each);
    return { risks, request, failure, mark: digest(settledRoots(found?.roots)) };
  }

  const combine = (w, seen, policy, scanned) => {
    const slow = work(w, seen.raw, policy, scanned);
    return { ...finish({ ...seen, workMark: slow.mark }, [...seen.risks, ...slow.risks]), ...(slow.request && { lastRequest: slow.request }) };
  };

  /** 完整查一遍。 */
  function inspect(w, policy = {}) {
    const seen = look(w, policy);
    return seen.kinds.includes('identity') ? seen : combine(w, seen, policy);
  }

  /** 几个窗口一起查：要复查进程时只等一次。和 windows 对应，读不了的那个给 { error }。 */
  function inspectAll(windows, policy = {}) {
    const seen = windows.map(w => { try { return { w, view: look(w, policy) }; } catch (error) { return { error }; } });
    const open = seen.filter(one => one.view && !one.view.kinds.includes('identity'));
    const scanned = lastingProcesses(open.map(one => probe(one.w, one.view.raw, policy)), { list, pause });
    open.forEach((one, i) => { try { one.view = combine(one.w, one.view, policy, scanned[i]); } catch (error) { delete one.view; one.error = error; } });
    return seen.map(one => one.view ?? { error: one.error });
  }

  /** 要关之前用：隔一会儿查两遍都没风险、读数没动，最后再快看一眼。查出风险当场返回。 */
  async function settle(w, policy = {}) {
    const first = inspect(w, policy);
    if (first.risks.length) return first;
    await sleep(700);
    const again = inspect(w, policy);
    if (again.risks.length) return again;
    const last = look(w, policy);
    if (last.risks.length) return last;
    if (first.mark !== last.mark || again.mark !== last.mark || first.workMark !== again.workMark)
      return finish(last, [{ kind: 'busy', text: '状态在变化' }]);
    return last;
  }
  return { look, work, inspect, inspectAll, settle };
}
