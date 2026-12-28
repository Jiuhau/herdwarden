#!/usr/bin/env node
// 窗口端巡查：先照看没收场的交接（lib/handoff-watch.mjs）和排着没投进去的窗口消息（lib/tell-queue.mjs），
// 再看一遍开着的 AI 窗口，做五件事——上下文快满提醒、掉线或额度中断后续跑、给窗口起名、
// 把交过的 Claude 会话名落地、关掉忘了关的临时窗口。调度定时开一个小进程跑一遍就退，卡死或出错不影响派活。
// 起名：没名字的补临时名；起过的会话名补到标签上；第一轮做完用客户端生成的会话标题起「项目·标题」，
// 没有标题才提醒一次。标签上已经有正式名的一律不动。
// 默认真的发。`cli.mjs patrol-send off` 之后只记录「本来会做什么」，不发消息、不改标签、不碰钩子的记录。
// 快满提醒和中断续跑按客户端看开关（auto-continue、auto-resume），关着的那家只记一条跳过。
//
//   node window/patrol.mjs run [--data 调度数据目录]      跑一遍（发不发看开关）
//   node window/patrol.mjs run --out 临时目录             跑一遍，记录写到别处，一定只记录
//   node window/patrol.mjs compare [--out 目录] [--since 时间] [--agy-log 文件]
//
// 只往输入框为空、按会话编号核实过的窗口发；输入框里有字改成桌面通知。不代替用户回答。
// 续跑和起名只发给空闲的窗口；上下文提醒看的是输入框能不能收话，Claude 干活时也发（排队送达），没送成的每一档都记原因。
// 必须让用户知道的事另记进中控台读的那份告知（lib/notices.mjs），桌面通知不是唯一出口。
// 只关主窗开窗时标了临时的窗口（核查和 close_window 同一套，空闲超过 15 分钟），别的窗口一律不关。
// 记录里只有类别、客户端、会话编号、面板编号、数字和结果，不记正文、标题和命令。
// Herdr 连着两条命令超时就当它没回应，这一遍到此为止，下一遍再来。
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { relayPanes, recoverOpening, settleOpenings } from './lib/relay-recovery.mjs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { displayName } from '../src/brand.mjs';
import * as agentsRegistry from './bin/agents-registry.mjs';
import { deliver, popup } from './bin/notify-window.mjs';
import { inputBlocker, inspectEditor, visibleScreen } from './bin/dispatch-readiness.mjs';
import { runtimeHerdr } from './hooks/dispatch-reports.mjs';
import { herdrCall, listWindowRegistrations, paneIdentity, readWindowRegistration, removeWindowRegistration, sameTerminal, sameWindow } from './bin/window-identity.mjs';
import { normalizeWindowName, provisionalName } from './bin/window-naming.mjs';
import { createHandoffLinks } from './skills/handoff/scripts/handoff-links.mjs';
import { detectStartupPrompt } from './lib/startup-guard.mjs';
import { createTemporaryWindows, stillTemporary } from './bin/temporary-windows.mjs';
import { fromAgents } from './lib/bridge.mjs';
import { compactLine } from './lib/compact-line.mjs';
import { watchHandoffs } from './lib/handoff-watch.mjs';
import { clearNotice, createNotices, notice } from './lib/notices.mjs';
import { createTellQueue, deliverTells } from './lib/tell-queue.mjs';
import { agentOf, agentsWith } from '../src/agents/index.mjs';
import { isEntry, publicScript, SETTINGS } from './lib/settings.mjs';
import { relayService } from './lib/relay-launch.mjs';
import { relayPlan, reminder } from './lib/quota-relay.mjs';
import { lastEvent } from './lib/patrol-records.mjs';
import { sessionTitle, titledName } from './lib/session-title.mjs';
import titleSignal from './bin/window-title-signal.cjs';
import { reminderSettings, bandOf, bucketOf, claimHook, hooked, hookBucket, hookStateFile, recordUsage, settingsOf, WINDOW_POLICY } from '../scheduler/lib/context.mjs';
import { promptPane } from './core/program-text.mjs';
import { switchOn } from '../scheduler/lib/switches.mjs';
import { vmReady, waitLines } from '../scheduler/lib/line.mjs';

const CLIENTS = agentsWith('window');
export const LIMITS = {
  transportWaitMs: 120_000,     // 掉线后至少等这么久再续
  transportAgeMs: 6 * 3_600_000, // 更早的掉线不再管，多半是用户自己放下了
  quotaAgeMs: 8 * 86_400_000,
  resumes: 3, resumeWindowMs: 6 * 3_600_000, // 同一会话这段时间里最多续这么多次
  landWaitMs: 120_000,          // 交过的会话名先让钩子、状态栏那条落地，过这么久还挂着才由巡查发改名命令
  temporaryIdleMs: 15 * 60_000, // 临时窗口最后一次活动后空闲超过这么久就关
  reminderStuckMs: 30 * 60_000, // 到线提醒这么久还没送进去，就告诉用户
  silentStop: 2,                // Herdr 连着超时这么多次，这一遍就收
  keepMs: 8 * 86_400_000,
  logBytes: 5 * 1024 * 1024,
};
// 提醒没送成的原因，写给用户看的
const MISSED = { draft: '输入框里有没发出去的字', approval: '它停在等你选择或审批的提示上', working: '它一直在干活，这家客户端干活时插不进话',
  unsettled: 'Herdr 报的窗口状态一直没稳定', unreadable: '认不准它的输入框现在能不能收话', 'handing-over': '它正在交接', identity: '窗口里换了会话',
  'hook-grace': '在等客户端自己的钩子先说', 'send-failed': '送过去没有送成' };
// 开窗流程留下的临时标记和补的临时名，都算还没起名
const PLACEHOLDER = /^(?:\d*|未命名·.*|只做启动命名.*|【分发】.*|【独立窗口】.*|dp-.*)$/;

// ---- 记录和状态 ----
export function openStore(dir) {
  const files = { log: path.join(dir, 'events.jsonl'), state: path.join(dir, 'state.json'), lock: path.join(dir, 'lock') };
  fs.mkdirSync(dir, { recursive: true });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  return {
    files,
    lock(now = Date.now()) {
      for (let i = 0; i < 2; i++) {
        try { fs.writeFileSync(files.lock, String(process.pid), { flag: 'wx' }); return true; }
        catch (e) {
          if (e.code !== 'EEXIST') throw e;
          try {
            const pid = Number(fs.readFileSync(files.lock, 'utf8'));
            if (pid && alive(pid) && now - fs.statSync(files.lock).mtimeMs < 600_000) return false;
            fs.rmSync(files.lock, { force: true });
          } catch { return false; }
        }
      }
      return false;
    },
    unlock() { fs.rmSync(files.lock, { force: true }); },
    read() {
      try { const s = JSON.parse(fs.readFileSync(files.state, 'utf8')); if (s?.sessions) return s; }
      catch (e) { if (e.code !== 'ENOENT') fs.renameSync(files.state, files.state + '.broken'); }
      return { sessions: {} };
    },
    write(state) {
      const tmp = `${files.state}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, files.state);
    },
    log(row) {
      try { if (fs.statSync(files.log).size > LIMITS.logBytes) fs.renameSync(files.log, files.log.replace(/jsonl$/, 'old.jsonl')); } catch { /* 还没有记录 */ }
      fs.appendFileSync(files.log, JSON.stringify(row) + '\n');
    },
  };
}

// ---- 发给窗口的话 ----
const FALLBACK_BANDS = {
  HANDOFF_TRIGGER: '自己挑交接的时机，不要停在半路：做完手上这一小节再交接；快做完了就先做完。',
  HANDOFF_DEFAULT: '自动交接默认沿用当前 AI 客户端和原账号。',
};
// 文案和公共钩子一致：固定的两段直接从公共脚本目录取
export async function loadBands() {
  try { const m = await fromAgents('hooks/context-bands.mjs'); return { HANDOFF_TRIGGER: m.HANDOFF_TRIGGER, HANDOFF_DEFAULT: m.HANDOFF_DEFAULT }; }
  catch { return FALLBACK_BANDS; }
}
export function contextText(client, { used, window }, { HANDOFF_TRIGGER, HANDOFF_DEFAULT }) {
  const wan = Math.round(used / 10_000);
  const lead = '这是给当前 AI 的提醒，不要向用户提示「建议 /handoff」或让用户手动交接。';
  const auto = '这是给当前 AI 的自动交接提醒，不要向用户提示「建议 /handoff」或让用户手动交接。';
  const own = agentOf(client).window?.reminder?.({ wan, used, window, lead, auto, trigger: HANDOFF_TRIGGER, rest: HANDOFF_DEFAULT,
    tool: publicScript('skills/handoff/scripts/auto_handoff.mjs').replaceAll('\\', '/') });
  return own ?? `【上下文 ${wan} 万，到提醒线了】${auto}${HANDOFF_TRIGGER}${HANDOFF_DEFAULT}确认无后台任务，不用派活入口，不手动关窗。`;
}
export const resumeText = (type) => `继续。（自动续跑：上一轮因${type === 'quota' ? '额度用完中断，额度现在恢复了' : '掉线中断'}。` +
  '请接着没做完的做；已经执行过或结果没核实的操作先查证，别重做。原来的任务范围、安全限制和审批照旧。）';
export const namingText = () => `本窗口现在挂的是临时名。看懂实质任务后，运行 node ${publicScript('bin/window-name.mjs').replaceAll('\\', '/')} "项目·在做什么" 交一个正式名就行，落地和核对都由系统做，不用管结果。`;

// ---- 额度有没有恢复 ----
// 记录里带重置时间的（Claude、agy）到点就算恢复；不带的看额度读数：只认中断之后读到的
export function quotaBack(rec, row, now) {
  if (rec.resetsAt) return now >= rec.resetsAt + 60_000;
  if (!row || row.status !== 'ok' || !(row.observedAt > rec.at + 60_000)) return false;
  const windows = row.windows ?? [];
  const empty = windows.find((w) => w.state === 'known' && w.remainingPercent < 1);
  if (empty) { if (empty.resetsAt) rec.resetsAt = empty.resetsAt; return false; }
  return now - rec.at >= 300_000 && windows.some((w) => w.state === 'known' || w.state === 'unlimited');
}

// 出错记成哪一类。只取类别和编号，不带错误文字（里面可能有正文、标题）
export function failure(e) {
  const { timeout, exit, code } = e?.herdr ?? {};
  const short = (v) => (/^[A-Za-z0-9_.-]{1,60}$/.test(String(v)) ? String(v) : 'Error');
  if (timeout || e?.code === 'ETIMEDOUT') return { category: 'timeout' };
  if (code) return { category: /not_found$/.test(code) ? 'gone' : 'herdr-error', code: short(code) };
  if (e?.herdr) return { category: 'exit', exit };
  if (e instanceof SyntaxError) return { category: 'bad-reply' };
  return { category: 'other', code: short(e?.code ?? e?.name ?? 'Error') };
}

// ---- 一遍巡查 ----
export async function patrol(d) {
  const store = openStore(d.dir);
  const quotaSlot = { taken: false };
  const counts = { windows: 0, would: 0, sent: 0, toasts: 0, renamed: 0, errors: 0 };
  if (!store.lock(d.now())) return { busy: true };
  try {
    const state = store.read();
    const mode = () => (d.sending() ? 'send' : 'record'); // 每次现看，开关马上生效
    const write = (row) => store.log({ t: d.now(), mode: mode(), ...row });
    const limits = reminderSettings(message => write({ kind: 'warning', what: 'context', message }));
    if (!state.since) { state.since = d.now(); write({ kind: 'start' }); }
    // 出错时带上是哪条 Herdr 命令；连着超时的次数用来判断它是不是没回应了
    let silent = 0;
    const herdr = (...args) => {
      try { const reply = d.herdr(...args); silent = 0; return reply; }
      catch (e) { e.step = `herdr ${args[0]} ${args[1]}`; if (failure(e).category === 'timeout') silent++; throw e; }
    };
    const failed = (e, step, who = {}) => { counts.errors++; write({ kind: 'error', ...who, step: e.step ?? step, ...failure(e) }); };
    let agents;
    try { agents = herdr('agent', 'list')?.result?.agents; }
    catch (e) { failed(e, 'list'); throw e; }
    if (!Array.isArray(agents)) throw new Error('Herdr 没返回窗口清单');
    const all = agents.map((agent) => ({ agent, window: paneIdentity(agent) })).filter((x) => x.window && CLIENTS.includes(x.window.client));
    // 接手后旧窗通常已经关闭。先从持久记录收尾，不依赖逐窗巡查。
    if (mode() === 'send' && settleOpenings(d, state, all, write, failed)) store.write(state);
    // 没收场的交接先看一遍，出错不影响后面的窗口
    if (d.handoffs) {
      try { await d.handoffs({ state, now: d.now(), sending: () => mode() === 'send', write }); }
      catch (e) { failed(e, 'handoffs'); }
      store.write(state);
    }
    // 窗口之间投不进去、排着的那些话：和上面一样，出错不影响后面的窗口
    if (d.tells) {
      try { counts.sent += (await d.tells({ now: d.now(), sending: () => mode() === 'send', write })) || 0; }
      catch (e) { failed(e, 'tells'); }
    }
    for (const [index, { agent, window }] of all.entries()) {
      counts.windows++;
      const at = { step: 'record' };
      // 同一会话开在两个面板里认不准是哪个，都不动
      const twins = window.sessionId && all.filter((x) => x.window.client === window.client && x.window.sessionId === window.sessionId).length > 1;
      try { await visit({ d: { ...d, herdr, quotaSlot, limits }, state, store, counts, write, mode, agent, window, twins, at }); }
      catch (e) { failed(e, at.step, { client: window.client, session: window.sessionId, pane: window.paneId }); }
      store.write(state);
      if (silent >= LIMITS.silentStop) {
        write({ kind: 'stop', why: 'herdr-no-reply', left: all.length - index - 1 });
        break;
      }
    }
    for (const [key, st] of Object.entries(state.sessions)) if (!st.relay?.opening && d.now() - (st.seen ?? 0) > LIMITS.keepMs) delete state.sessions[key];
    state.lastRun = d.now();
    store.write(state);
    return counts;
  } finally { store.unlock(); }
}

async function visit({ d, state, store, counts, write, mode, agent, window, twins, at }) {
  const { client, sessionId, paneId } = window, now = d.now();
  const st = state.sessions[`${client}/${sessionId ?? paneId}`] ??= { epoch: 0 };
  st.seen = now;
  const who = { client, session: sessionId, pane: paneId };
  const once = (key, row) => { const k = `${mode()}/${key}`; st.once ??= {}; if (!st.once[k]) { st.once[k] = now; write({ ...who, ...row }); return true; } return false; };
  const idle = ['idle', 'done'].includes(agent.agent_status);
  // ---- 忘了关的临时窗口 ----
  // 开它的主窗在不在都照关。返回 true 表示这个窗口已经动过关闭命令，这一遍别的都不做。
  const reap = async () => {
    // 关闭命令发过一次就不再发
    if (!st.idle || now - st.idle.since <= LIMITS.temporaryIdleMs || st.closeTried) return false;
    if (sessionId) {
      if (!idle || !stillTemporary(d.temporary.read(paneId), window) || handedOver()) return false;
    } else if (d.links.busy?.(paneId) || !d.temporary.fromLaunch(window)) return false;
    const key = `close/${st.idle.since}`, apply = mode() === 'send';
    if (!apply && st.once?.[`record/${key}`]) return false;
    const result = await d.close(window, { apply, beforeClose: () => { st.closeTried = now; store.write(state); } });
    if (result.state === 'preserved') {
      // 只记类别不记原文：focused 正在看，draft 有草稿，busy 在忙或状态在变，process-query 查不到或认不出进程，
      // process 真有后台进程，scheduler-query 问不到调度，tasks 有后台任务，unreported 有没签收的子任务，identity 窗口换了，
      // unverified 其他核不准
      const why = [...(result.kinds ?? ['unverified'])].sort().join('+'), mark = `${mode()}/${key}/${why}`;
      if (st.closeKept !== mark) { st.closeKept = mark; write({ ...who, kind: 'skip', what: 'close', why }); } // 原因变了再记一条
      return false;
    }
    if (result.state === 'closable') { if (once(key, { kind: 'would', what: 'close', how: 'pane' })) counts.would++; return false; }
    write({ ...who, kind: 'sent', what: 'close', how: 'pane', result: result.state });
    if (result.state === 'closed') counts.closed = (counts.closed ?? 0) + 1;
    return true;
  };

  if (twins) { once(`identity/${paneId}`, { kind: 'skip', why: twins ? 'two-panes' : 'no-session' }); return; }

  if (!sessionId) {
    once(`identity/${paneId}`, { kind: 'skip', why: 'no-session' });
    // 启动提示可能没有会话编号。只认本次开窗的终端，换终端或状态变化重新计时。
    if (agent.agent_session?.value || !window.client || !['idle', 'done', 'unknown'].includes(agent.agent_status)
        || !detectStartupPrompt(d.screen(paneId))) {
      delete st.idle;
      return;
    }
    if (st.idle?.terminal !== window.terminalId || st.idle.seq !== agent.state_change_seq) {
      st.idle = { terminal: window.terminalId, seq: agent.state_change_seq, since: now };
      return;
    }
    await reap();
    return;
  }
  if (idle) { if (st.idle?.seq !== agent.state_change_seq) st.idle = { seq: agent.state_change_seq, since: now }; st.lastIdle = now; }
  else delete st.idle;
  const settled = () => idle && now - st.idle.since >= d.graceMs; // 让公共钩子先说

  const owner = d.registry.sessionOwner(client, sessionId, { registry: d.data });
  if (!owner) { once('record', { kind: 'unreadable', what: 'record' }); return; }
  who.account = owner.account;
  once('seen', { kind: 'seen' });
  const own = agentOf(client), file = own.context?.file?.(owner.home, sessionId) ?? owner.file;

  // 这个窗口的活是不是已经交给续窗了（正在交接也算）：是的话什么话都不往旧窗里送
  const handedOver = () => d.links.busy?.(paneId) || d.links.find(sessionId).some((l) => l.closes && l.from.sessionId === sessionId && l.from.client === client);
  // 能不能往里送：ok | draft（用户在打字）| busy（在干活、等审批、在交接或认不准）
  const gate = () => {
    if (!idle || handedOver()) return 'busy';
    const fresh = d.herdr('agent', 'get', paneId)?.result?.agent;
    if (!sameTerminal(paneIdentity(fresh), window)) return 'busy';
    const { blocker } = inspectEditor(fresh, d.screen, true);
    return !blocker ? 'ok' : blocker === '输入框有草稿' ? 'draft' : 'busy';
  };
  // 上下文提醒用的：输入框现在收不收话。收得到返回 null，收不到返回原因（类别见 inputBlocker）
  const closedBox = () => {
    if (handedOver()) return 'handing-over';
    const fresh = d.herdr('agent', 'get', paneId)?.result?.agent;
    if (!sameTerminal(paneIdentity(fresh), window)) return 'identity';
    return inputBlocker(fresh, d.screen, () => event.kind === 'done');
  };
  const tab = () => d.herdr('tab', 'get', window.tabId)?.result?.tab;
  const nameOf = () => { try { return tab()?.label || paneId; } catch { return paneId; } };
  const toast = async (key, text, what) => {
    if (!once(`toast/${key}`, { kind: mode() === 'send' ? 'toast' : 'would', what, how: 'toast' })) return;
    if (mode() === 'send') { await d.popup({ title: displayName(), text, key: `patrol/${key}` }); counts.toasts++; }
    else counts.would++;
  };
  // 记进中控台读的告知；只记录模式不碰
  const tell = (kind, key, text, action, details) => {
    if (mode() !== 'send') return;
    const name = nameOf();
    notice(key, { kind, action, details, text: `窗口${name === paneId ? '' : `「${name}」`}（面板 ${paneId}）${text}`, window, name }, d.notices);
  };
  const untell = (key) => { if (mode() === 'send') clearNotice(key, d.notices); };
  // 送一条话。返回 true 表示这件事办完了（记过、送到了，或可能已经送到），false 下一遍再试
  const send = async (what, key, text, extra = {}, whenBusy) => {
    if (mode() !== 'send') { write({ ...who, kind: 'would', what, how: 'message', ...extra }); counts.would++; return true; }
    store.write(state);
    const label = nameOf();
    const result = await d.deliver({ client, sessionId, text, key, ...(whenBusy && { whenBusy }) }, {
      show: (title, body) => d.show(displayName(), `「${label}」没能送进去：${body}`),
    });
    write({ ...who, kind: 'sent', what, how: result.how, ...extra });
    const done = result.delivery === 'received' || result.delivery === 'sending' ||
      result.how === 'woke' || /没核实到|可能已送出/.test(result.detail ?? '');
    if (done) counts.sent++;
    return done;
  };

  at.step = 'state';
  const event = lastEvent(client, sessionId, file);
  if (event.kind === 'unknown') once('state', { kind: 'unreadable', what: 'state' });

  // 接力记录先落盘再开窗。巡查中断、重启或旧账号同时恢复，都不能再把这轮叫醒。
  const quotaRelay = async () => {
    const simulate = d.inspect === 'simulate', preview = d.inspect === 'preview';
    if (st.relay?.opening) {
      if (preview || simulate) return { why: '上一次接力仍在核实，未重复开窗' };
      if (mode() !== 'send' || recoverOpening({ d, window, st, tell, write, who })) return true;
      store.write(state);
    }
    if (!simulate && !preview && event.kind === 'quota' && d.quotaSlot?.taken) return false;
    const plan = await relayPlan({ relay: d.relay, window, agent, owner, state, st, links: d.links, now,
      row: d.quota()?.[owner.account], busy: handedOver, child: child(), event, blocker: closedBox,
      temporary: d.temporary, simulate, preview });
    if (preview) return plan;
    const { action, target, why, record } = plan;
    if (!action) {
      if (st.relayWaiting && !simulate && mode() === 'send') {
        untell(`relay/${client}/${sessionId}`);
        delete st.relayWaiting;
      }
      return simulate ? plan : false;
    }
    const key = `relay/${client}/${sessionId}`;
    if (mode() !== 'send') {
      counts.would++;
      write({ ...who, kind: 'would', what: 'relay', action });
      return simulate ? { why: '巡查发送已关' } : true;
    }
    if (action === 'wait') {
      if (!simulate) {
        tell('quota-wait', key, why);
        st.relayWaiting = true;
      }
      return simulate ? plan : event.kind === 'quota';
    }
    const current = lastEvent(client, sessionId, file);
    if (current.kind !== event.kind || current.id !== event.id || closedBox()) return simulate ? { why: '旧窗状态变化' } : true;
    const id = key + '/' + record.key;
    if (action === 'warn') {
      if (!await send('relay', id, reminder(target, why), {}, 'queue')) return true;
      st.relay = record;
      store.write(state);
    } else {
      if (gate() !== 'ok') return simulate ? { why: '旧窗不空闲' } : true;
      const job = randomUUID(), before = relayPanes(d, window);
      if (d.quotaSlot) d.quotaSlot.taken = true;
      if (st.relayTries?.key !== record.key) st.relayTries = { key: record.key, accounts: [] };
      st.relayTries.accounts.push(target.account);
      st.relay = { ...record, opening: job, target: target.account, before };
      store.write(state);
      tell('quota-relay', 'relay-attempt/' + job, `${why}，从 ${owner.account} 交给 ${target.account}，正在开续窗。`);
      await d.relay.launch({ id: job, window, account: owner.account, target, cwd: agent.cwd, body: plan.body, cursor: plan.cursor, event, simulate });
      write({ ...who, kind: 'relay', action, result: 'submitted' });
    }
    untell(key);
    delete st.relayWaiting;
    const message = `${why}，${action === 'warn' ? '已提醒交接' : '已代写交接，正在开续窗'}（${owner.account} → ${target.account}）。`;
    if (action === 'warn') tell('quota-relay', id, message);
    await toast(id, `「${nameOf()}」${message}`, 'relay');
    return simulate ? { action, target, why } : true;
  };

  // ---- 上下文快满 ----
  const context = async () => {
    const usage = d.usage({ client, home: owner.home, sessionId, registry: d.registry });
    if (!usage) { once(`usage/${st.epoch}`, { kind: 'unreadable', what: 'usage' }); return false; }
    let model = null;
    if (own.window.snapshot) { // 它自己的钩子按状态栏快照里的型号和窗口大小认，这里跟它一致
      try {
        const snap = own.window.snapshot({ cacheDir: () => d.registry.agyCacheDir({ registry: d.data }), sessionId });
        model = snap.model; usage.window = snap.window ?? usage.window;
      } catch { /* 没有快照，钩子也不会提醒 */ }
    }
    const capabilities = d.data.clients.find((c) => c.id === client)?.capabilities ?? {};
    const set = settingsOf(client, usage.file);
    const band = bandOf({ client, ...set, window: usage.window }, capabilities, d.limits);
    const bandKey = `${band.first}/${band.step}`;
    if (st.bandKey && st.bandKey !== bandKey) {
      st.epoch++; delete st.detected; delete st.handled;
    }
    st.bandKey = bandKey;
    const bucket = bucketOf(usage.used, band);
    if (bucket < 0) { // 压缩后回到线下：下次越线重新提醒
      if (st.detected !== undefined) { st.epoch++; delete st.detected; delete st.handled; }
      delete st.handledUsed;
      untell(`reminder/${client}/${sessionId}`); delete st.missed;
      return false;
    }
    const ctx = { client, home: owner.home, sessionId, data: d.data, registry: d.registry };
    const hasHook = hooked(client, owner.home, own.window.hookScript);
    // 钩子撤了以后它的记录没人清（压缩后也不删），还认的话下次越线会漏提醒；只认巡查自己记的
    const hook = hasHook ? hookBucket(ctx, band, WINDOW_POLICY) : -1;
    const numbers = { bucket, used: usage.used, level: band.first + bucket * band.step };
    if (bucket > (st.detected ?? -1)) {
      st.detected = bucket; st.detectedAt = now;
      write({ ...who, kind: 'context', ...numbers, window: usage.window ?? null, hooked: hasHook, hook, idle });
    }
    st.handled ??= {};
    st.handledUsed ??= {};
    const channel = mode();
    const said = st.handled[channel] ?? -1;
    if (bucket <= said) return false;
    if (Number.isFinite(st.handledUsed[channel]) && usage.used < st.handledUsed[channel] + band.step) return false;
    if (hook >= bucket) {
      st.handled[channel] = bucket;
      st.handledUsed[channel] = Math.max(st.handledUsed[channel] ?? 0, usage.used);
      delete st.missed;
      untell(`reminder/${client}/${sessionId}`);
      once(`hook/${st.epoch}/${bucket}`, { kind: 'skip', what: 'context', why: 'hook-already', ...numbers });
      return false;
    }
    // 用户停下的、掉线或没额度停住的窗口不发：这条话会让它重新干起来（中断的先走续跑，接着干了再提醒）
    if (['stopped', 'quota', 'transport'].includes(event.kind)) { once(`halted/${st.epoch}/${bucket}`, { kind: 'skip', what: 'context', why: event.kind, ...numbers }); return false; }
    if (!d.enabled('auto-continue', client)) { once(`off/context/${st.epoch}/${bucket}`, { kind: 'skip', what: 'context', why: 'switched-off', ...numbers }); return false; }
    // 离自动压缩只差一档：再送不到就要压缩了，改用立即送
    const compact = (d.compactLine ?? compactLine)({ client, home: owner.home, sessionId, file: owner.file });
    // 没有压缩设置的客户端按本会话报告的容量估算，拿不到就不猜。
    const near = compact !== null ? usage.used >= compact - band.step : !own.window.compactLine &&
      (usage.window > 0 ? usage.used >= usage.window - band.step :
        Boolean(own.window.nearLimit?.(d.screen(paneId), usage.used, band.step)));
    // 没送成：每一档的每种原因记一条；快压缩了还没送到、或者一直送不进去，记进告知让用户知道
    const missed = (why) => {
      once(`missed/${st.epoch}/${bucket}/${why}`, { kind: 'skip', what: 'context', why, status: agent.agent_status, ...numbers });
      st.missed ??= { at: now };
      if (near || now - st.missed.at >= LIMITS.reminderStuckMs) tell('reminder', `reminder/${client}/${sessionId}`,
        `上下文到 ${Math.round(usage.used / 10_000)} 万了${near ? '，快到上下文上限了' : ''}，让它交接的提醒还没送进去：${MISSED[why]}。`);
      return false;
    };
    const waited = idle ? settled() : now - (st.detectedAt ?? 0) >= d.graceMs;
    if (hasHook && !waited) return missed('hook-grace');
    const blocked = closedBox();
    const key = `patrol/${client}/${sessionId}/context/${st.epoch}/${bucket}`;
    if (blocked === 'draft') await toast(key, `「${nameOf()}」上下文到 ${Math.round(usage.used / 10_000)} 万了，输入框里有字，提醒没送进去`, 'context');
    if (blocked) return missed(blocked);
    // 先在钩子的记录里占住这一档，钩子就不再说一遍；没送出去就原样放回
    let undo = () => {};
    if (mode() === 'send' && hasHook) {
      const target = hookStateFile(ctx);
      const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
      claimHook(ctx, band, { ...usage, model }, { policy: WINDOW_POLICY, by: 'patrol' });
      undo = () => { if (before) fs.writeFileSync(target, before); else fs.rmSync(target, { force: true }); };
    }
    // 前面几档一次都没送到、或这一档已经没送成过，才用立即送，平时排队就够
    const urgent = near && !idle && (said < 0 || Boolean(st.missed));
    let done = false;
    try { done = await send('context', key, contextText(client, usage, d.bands), { ...numbers, ...(!idle && { busy: urgent ? 'now' : 'queue' }) }, urgent ? 'now' : 'queue'); }
    finally { if (!done) undo(); }
    if (!done) return missed('send-failed') || true;
    st.handled[channel] = bucket;
    st.handledUsed[channel] = usage.used;
    delete st.missed;
    if (urgent) tell('reminder', `reminder/${client}/${sessionId}`, `上下文到 ${Math.round(usage.used / 10_000)} 万了，已按「立即送」请求提交交接提醒，实际读取时机由客户端决定。`, null);
    else untell(`reminder/${client}/${sessionId}`);
    return true;
  };

  // ---- 中断续跑 ----
  const resume = async () => {
    if (event.kind !== 'quota' && event.kind !== 'transport') return false;
    st.events ??= {};
    let rec = st.events[event.id];
    if (!rec) {
      rec = st.events[event.id] = { at: event.at, resetsAt: event.resetsAt, type: event.kind };
      write({ ...who, kind: 'interrupted', type: event.kind, at: event.at, ...(event.code && { code: event.code }), ...(event.resetsAt && { resetsAt: event.resetsAt }) });
    }
    if (rec[mode()]) return false;
    const skip = (why) => { once(`resume/${event.id}/${why}`, { kind: 'skip', what: 'resume', why, type: event.kind }); return false; };
    if (now - event.at > (event.kind === 'quota' ? LIMITS.quotaAgeMs : LIMITS.transportAgeMs)) return skip('stale');
    if (!d.enabled('auto-resume', client)) return skip('switched-off');
    if (handedOver()) return skip('successor');
    if (agent.agent_status === 'blocked') return skip('approval');
    if (event.kind === 'quota') {
      if (!quotaBack(rec, d.quota()?.[owner.account], now)) return skip('quota-wait');
    } else if (now - event.at < LIMITS.transportWaitMs) return false;
    if (!await d.lineReady(client, owner.account)) return skip('line-wait');
    st.resumes = (st.resumes ?? []).filter((r) => now - r.at < LIMITS.resumeWindowMs);
    if (st.resumes.filter((r) => r.mode === mode()).length >= LIMITS.resumes) {
      await toast(`cap/${client}/${sessionId}/${event.id}`, `「${nameOf()}」接连中断，已经自动续了 ${LIMITS.resumes} 次，不再续，请看一下`, 'cap');
      return false;
    }
    const ready = gate(), key = `patrol/resume/${client}/${event.id}`;
    if (ready === 'draft') await toast(key, `「${nameOf()}」中断的活可以接着做了，输入框里有字，没自动发「继续」`, 'resume');
    if (ready !== 'ok') return skip(ready === 'draft' ? 'draft' : `not-ready-${agent.agent_status}`);
    // 发之前再看一眼记录：这中间用户可能自己接着干了
    if (lastEvent(client, sessionId, file).id !== event.id) return false;
    if (await send('resume', key, resumeText(event.kind), { type: event.kind, at: event.at })) {
      rec[mode()] = now;
      st.resumes.push({ at: now, mode: mode() });
    }
    return true;
  };

  // ---- 起名和会话名落地 ----
  // 交过还没生效的会话名（window-name.mjs 写的待办）
  const pendingName = () => {
    if (!own.window.naming?.pendingFile) return null;
    const target = own.window.naming.pendingFile(d.home, sessionId);
    try { return { file: target, name: fs.readFileSync(target, 'utf8'), at: fs.statSync(target).mtimeMs }; } catch { return null; }
  };
  const titles = () => sessionTitle({ client, sessionId, home: owner.home, file: owner.file });
  const bare = (current) => { const label = String(current.label ?? '').trim(); return !label || label === String(current.number ?? ''); };
  const unnamed = (current) => bare(current) || PLACEHOLDER.test(String(current.label ?? '').trim());
  const child = () => { const r = d.registration(paneId); return r?.role === 'child' && sameWindow(r.window, window); };
  // 改标签前再核一次：还是那个会话，标签这会儿没被别人改过
  const renameTab = (current, name, source) => {
    if (mode() !== 'send') { if (once(`rename/${source}`, { kind: 'would', what: 'rename', how: 'tab', source })) counts.would++; return; }
    const again = tab();
    if (again?.label !== current.label || again.pane_count !== 1 || !sameWindow(paneIdentity(d.herdr('agent', 'get', paneId)?.result?.agent), window)) return;
    // 先记下再改：改没改成都不重发
    st.once ??= {};
    const tried = `tried/${window.tabId}/${name}`;
    if (st.once[tried]) return;
    st.once[tried] = now;
    store.write(state);
    d.herdr('tab', 'rename', window.tabId, name);
    counts.renamed++;
    write({ ...who, kind: 'sent', what: 'rename', how: 'tab', source });
  };
  // 自动拼的名字和别的标签撞了就带上面板号，免得按名字找错窗口
  const unique = (name) => {
    const tabs = d.herdr('tab', 'list')?.result?.tabs ?? [];
    if (!tabs.some((t) => t.tab_id !== window.tabId && t.label === name)) return name;
    return normalizeWindowName(`${name}·${paneId.split(':').pop().slice(1)}`) ?? name;
  };

  // 交过的会话名还没生效：钩子和状态栏那条先办，过两分钟还挂着就趁窗口空闲发改名命令。
  // /rename 是客户端本地命令，不会让模型回答。返回 true 表示这一遍往窗口里送过东西了。
  const land = () => {
    const pending = pendingName();
    if (!pending || normalizeWindowName(pending.name) !== pending.name) return false;
    const found = titles();
    const clear = () => { try { if (fs.readFileSync(pending.file, 'utf8') === pending.name) fs.rmSync(pending.file); } catch { /* 别处已经清了 */ } };
    if (found.given === pending.name) {
      if (mode() !== 'send') return false;
      const current = tab();
      if (current?.tab_id === window.tabId && current.pane_count === 1 && unnamed(current)) renameTab(current, pending.name, 'given');
      clear();
      write({ ...who, kind: 'landed', what: 'name' });
      return false;
    }
    // 交名以后用户自己又改过名，以用户的为准：这份待办作废，免得以后又盖回去
    if (found.since > pending.at) {
      once(`land/newer/${pending.at}`, { kind: 'skip', what: 'land', why: 'renamed-since' });
      if (mode() === 'send') clear();
      return false;
    }
    if (!settled() || now - pending.at < LIMITS.landWaitMs) return false;
    st.once ??= {};
    const key = `${mode()}/land/${pending.at}`;
    if (st.once[key]) return false;
    if (d.submitted(pending.name, pending.at)) { once(`land/sent/${pending.at}`, { kind: 'skip', what: 'land', why: 'already-sent' }); return false; }
    if (gate() !== 'ok') return false;
    if (mode() !== 'send') { st.once[key] = now; write({ ...who, kind: 'would', what: 'land', how: 'rename' }); counts.would++; return false; }
    // 上面看过之后状态栏那条还可能抢先发，发之前和它占同一个位。占位出错时什么都不记，下一遍再试
    const claimed = d.claim(titleSignal.signatureOf(['idle-rename', pending.name, pending.at]));
    st.once[key] = now; // 先记下再发：发没发到都不重发
    if (!claimed) { once(`land/sent/${pending.at}`, { kind: 'skip', what: 'land', why: 'already-sent' }); return false; }
    store.write(state);
    promptPane(d.herdr, paneId, '/rename ' + pending.name);
    counts.sent++;
    write({ ...who, kind: 'sent', what: 'land', how: 'rename' });
    return true;
  };

  const naming = async () => {
    const current = tab();
    if (!current || current.tab_id !== window.tabId || current.pane_count !== 1 || !unnamed(current)) return false;
    // 子窗的正式名由派活给；正在交接的旧窗不管；名字交了还没落地的等它
    if (!child() && !handedOver() && !pendingName()) {
      const found = titles();
      // 起过的名字马上补回标签（续开的旧会话常见）
      const given = normalizeWindowName(found.given);
      if (given && !PLACEHOLDER.test(given)) { renameTab(current, given, 'given'); return false; }
      // 客户端生成的标题等第一轮做完再用
      const titled = found.generated && event.kind === 'done' && settled()
        && titledName(agent.cwd, found.generated, { projects: d.projects, home: d.home });
      if (titled && !PLACEHOLDER.test(titled)) { renameTab(current, unique(titled), 'generated'); return false; }
    }
    if (bare(current)) { renameTab(current, `${provisionalName(agent.cwd)}·${paneId.split(':').pop().slice(1)}`, 'provisional'); return false; }
    st.named ??= {};
    if (st.named[mode()] || event.kind !== 'done' || !settled() || child() || pendingName()) return false;
    // 起名钩子还装着的客户端由钩子提醒，这里不再说一遍
    if (own.window.namingHook && hooked(client, owner.home, 'window-title.mjs')) { once('name/hook', { kind: 'skip', what: 'name', why: 'hook-already' }); return false; }
    if (gate() !== 'ok') return false; // 起名不值得打扰正在打字的人
    if (await send('name', `patrol/name/${client}/${sessionId}`, namingText())) st.named[mode()] = now;
    return true;
  };

  if (d.inspect) return quotaRelay();
  if (d.relay) {
    at.step = 'relay';
    if (st.relay && !st.relay.opening) {
      const reset = st.relay.reset;
      if (reset && reset <= now) delete st.relay;
      if (!reset) {
        const reading = d.quota()?.[owner.account];
        if (reading?.status === 'ok' && reading.observedAt > st.relay.at &&
            reading.windows?.some(w => w.state === 'known') &&
            reading.windows.every(w => w.state === 'unlimited' || (w.state === 'known' && w.remainingPercent >= st.relay.startBelow))) delete st.relay;
      }
    }
    try {
      if (await quotaRelay()) return;
    } catch (e) {
      if (st.relay?.opening) throw e;
      write({ ...who, kind: 'error', step: 'relay', ...failure(e) });
    }
  }
  // 一遍里一个窗口最多送一次
  at.step = 'close';
  if (await reap()) return;
  at.step = 'resume';
  if (await resume()) return;
  at.step = 'context';
  if (await context()) return;
  at.step = 'land';
  if (land()) return;
  at.step = 'naming';
  await naming();
}

// 只检查给定窗口，不跑整遍巡查。预览不落盘、不领消息、不叫醒任何窗口。
export async function inspectRelay(d, id, simulate = false) {
  const all = d.herdr('agent', 'list').result.agents.map(agent => ({ agent, window: paneIdentity(agent) }));
  const hits = all.filter(({ window: w }) => w?.sessionId && [w.paneId, w.sessionId].includes(id));
  if (hits.length !== 1 || all.filter(x => x.window?.sessionId === hits[0].window.sessionId).length !== 1) throw Error('没有唯一匹配的窗口');
  const { window, agent } = hits[0];
  if (simulate && !stillTemporary(d.temporary.read(window.paneId), window)) throw Error('只允许开窗时标为临时的窗口模拟额度用完');
  const store = simulate ? openStore(d.dir) : null;
  if (simulate && !store.lock()) throw Error('正在巡查，稍后再试');
  try {
    let state = { sessions: {} };
    const file = path.join(d.dir, 'state.json');
    if (fs.existsSync(file)) state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const mode = () => simulate && d.sending() ? 'send' : 'record';
    return await visit({ d: { ...d, inspect: simulate ? 'simulate' : 'preview' }, state, store, counts: { would: 0, toasts: 0 },
      write: row => store?.log({ t: d.now(), mode: mode(), ...row }), mode, agent, window, at: {} }) ?? { why: '认不准会话归属' };
  } finally { store?.unlock(); }
}

// ---- 接到真环境 ----
async function environment(values) {
  const [{ loadSettings }, { loadConfig }, { realHerdr }] = await Promise.all([
    import('../scheduler/lib/settings.mjs'), import('../src/config.mjs'), import('../src/channel.mjs')]);
  const settings = loadSettings(values.data ? { data: path.resolve(values.data) } : {});
  const config = loadConfig();
  // 调度进程里没有 HERDR_ 变量，从 AI 窗口里手动跑时指的又是网关；都换成真的
  const real = realHerdr(process.env);
  const bin = real.bin ?? config.scheduler.herdr;
  if (!bin) throw new Error('找不到 Herdr 程序，在管家配置的 scheduler.herdr 里写明');
  Object.assign(process.env, { HERDR_BIN_PATH: bin, HERDR_SOCKET_PATH: real.socket });
  const env = process.env;
  const data = agentsRegistry.loadRegistry().data;
  const lines = waitLines(config.lines);
  const notices = createNotices(), links = createHandoffLinks(), temporary = createTemporaryWindows();
  return {
    settings,
    deps: {
      dir: values.out ? path.resolve(values.out) : path.join(settings.data, 'patrol'),
      sending: () => !values.out && switchOn(settings, 'patrol-send'),
      enabled: (name, client) => switchOn(settings, name, undefined, client),
      now: Date.now, graceMs: settings.contextHookGraceMs, home: os.homedir(), projects: SETTINGS.projects,
      herdr: (...args) => herdrCall(env, ...args), screen: visibleScreen,
      registry: agentsRegistry, data, usage: recordUsage,
      notices, links, registration: readWindowRegistration,
      relay: relayService(settings, LIMITS.quotaAgeMs),
      temporary,
      // 送不进去不弹通知：过一会儿还没动静会记进告知
      handoffs: (run) => watchHandoffs({ ...run, herdr: runtimeHerdr(env), links, notices, temporary, identities: { list: listWindowRegistrations, remove: removeWindowRegistration },
        deliver: (args) => deliver(args, { env, show: () => true }) }),
      // 排着的窗口消息送不进去不弹通知：排满 30 分钟会记进告知
      tells: (run) => deliverTells({ ...run, queue: createTellQueue(), notices, deliver: (args) => deliver(args, { env, show: () => true }) }),
      close: async (window, options) => { // 用到才载入关窗那一套
        const [{ temporaryCloser }, { createReportStore, runtimeHerdr }] = await Promise.all([
          import('./bin/dispatch-manual.mjs'), import('./hooks/dispatch-reports.mjs')]);
        return temporaryCloser({ herdr: runtimeHerdr(env), store: createReportStore() })(window, options);
      },
      submitted: (name, at) => titleSignal.wasSubmitted(name, at, env),
      claim: (signature) => titleSignal.claimSubmit(signature, env),
      quota: () => { try { return JSON.parse(fs.readFileSync(settings.quota, 'utf8')).accounts; } catch { return null; } },
      lineReady: async (client, account) => {
        const route = data.accounts.find((a) => a.id === account)?.route;
        const line = lines.find((l) => l.client === client && l.route === route);
        return !line || vmReady({ port: line.port });
      },
      bands: await loadBands(),
      deliver: (args, extra) => deliver(args, { env, ...extra }),
      popup,
      show: (title, body) => {
        try { herdrCall(env, 'notification', 'show', title, '--body', body.slice(0, 300), '--sound', 'request'); return true; } catch { return false; }
      },
    },
  };
}

async function main() {
  const { values, positionals: [command = 'run', id] } = parseArgs({ allowPositionals: true, options: {
    ...Object.fromEntries(['data', 'out', 'since', 'agy-log'].map((k) => [k, { type: 'string' }])), simulate: { type: 'boolean' } } });
  if (command === 'relay') {
    if (!id || values.out || values.data) throw Error('用法：node window/patrol.mjs relay 面板或会话编号 [--simulate]');
    const { deps } = await environment(values);
    console.log(JSON.stringify(await inspectRelay(deps, id, values.simulate), null, 2));
    return;
  }
  if (values.simulate) throw Error('只能对指定临时窗口模拟');
  if (command === 'compare') {
    const [{ compare, format }, { loadSettings }] = await Promise.all([import('./lib/patrol-compare.mjs'), import('../scheduler/lib/settings.mjs')]);
    const settings = loadSettings(values.data ? { data: path.resolve(values.data) } : {});
    console.log(format(await compare({ data: settings.data, dir: values.out, since: values.since, agyLog: values['agy-log'] })));
    return;
  }
  if (command !== 'run') throw new Error('用法：node window/patrol.mjs run|compare');
  const { settings, deps } = await environment(values);
  if (!values.out && !switchOn(settings, 'patrol')) return console.log('巡查已关（cli.mjs patrol on 打开）');
  console.log(JSON.stringify(await patrol(deps)));
}

if (isEntry(import.meta.url)) main().catch((e) => { console.error(String(e.message ?? e).slice(0, 300)); process.exitCode = 1; });
