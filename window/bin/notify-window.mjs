// 通知主窗：空闲且输入框空就叫醒，否则弹桌面通知。给后台调度程序用，也能当命令行用。
//
//   notifyWindow({ client, sessionId, text, key, whenBusy?, limit? }) → { how, delivery, detail, sessionId?, client?, name? }
//     how：woke 已送进去并核实收到；toast 已弹桌面通知；gone 主窗已不在也没有续窗，已弹桌面通知。
//     delivery 给程序看，别按 detail 的文字猜：received 核实收到；sending 送出去了但没核实（可能已经进去了，别重发）；
//     blocked 没送（输入框有字、在忙之类）；gone 主窗没了；claimed 这一条别处正在办、这次没送过，可以过一会儿再试。
//     limit 正文上限，默认 2000，最多 9000：只有自己知道正文多长的调用方才抬，别处照旧 2000。
//     whenBusy 不写只在空闲时送。queue 允许忙时提交，now 在确认仍排队后按一次客户端的立即送出键。
//     主窗已续窗时多带新窗的 sessionId、client、name。两种通知都没弹出时抛错，同一 key 可以再试。
//   toast({ title, text, key }) → true（同一 key 只弹一次，已弹过也返回 true），没弹出就抛错。
//
//   echo '{"client":"claude","sessionId":"…","text":"…","key":"…"}' | node notify-window.mjs window|toast
//
// 同一 key：叫醒过的不再送；只弹过通知的，再调只试着叫醒，不重复弹；送出但没核实到的也不重送，避免主窗收两遍。
// 绝不覆盖用户正在打的字：提交前反复核对同一会话、空闲、输入框为空。
// 导出函数每次开一个子进程干活：Herdr 命令是同步的，不能卡住常驻的调度程序；也保证用的是最新代码。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { agentOf, unsupported } from '../../src/agents/index.mjs';
import { canonicalClient } from './agents-registry.mjs';
import { paneIdentity, sameTerminal } from './window-identity.mjs';
import { withControl } from './dispatch-control-state.mjs';
import { confirmDelivery } from './busy-delivery.mjs';
import { captureCursor, hasReceipt, queuedReceipt } from './dispatch-native-evidence.mjs';
import { herdrAction, idleEditor, inputBlocker, visibleScreen } from './dispatch-readiness.mjs';
import { runtimeHerdr } from '../hooks/dispatch-reports.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { sendPromptToPane } from '../skills/handoff/scripts/kimi-tui.mjs';
import { turnEnd } from '../skills/handoff/scripts/turn-end.mjs';
import { windowsToast } from '../lib/windows-toast.mjs';
import { herdrProgram, isEntry, publicScript, SETTINGS } from '../lib/settings.mjs';
import { promptPane } from '../core/program-text.mjs';
import { nameOf } from '../mcp/window-dispatch/window-map.mjs';

const SELF = publicScript('bin/notify-window.mjs');
const ROOT = SETTINGS.notify;
const HERDR = herdrProgram();
const LIMIT_MS = 90_000, STALE_CLAIM_MS = 120_000;
export const TEXT_MAX = 2000, TEXT_CEILING = 9000;
const TITLE = 'AI 后台任务';
const hash = (...x) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 32);

function checkText(name, value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
    throw Error(`${name}为空、过长或包含控制字符`);
  return value.replaceAll('\r\n', '\n').trim();
}

function runtime(deps) {
  const env = deps.env || { ...process.env, HERDR_BIN_PATH: process.env.HERDR_BIN_PATH || HERDR };
  const herdr = deps.herdr || runtimeHerdr(env);
  return {
    env, herdr, root: deps.root || ROOT, now: deps.now || Date.now, sleep: deps.sleep || delay,
    action: deps.action || herdrAction(env), screen: deps.screen || ((pane) => visibleScreen(pane, env)),
    // 输入框里的灰色提示（「Press up to edit queued messages」）只有带样式读屏才和用户打的字分得开
    box: deps.screen || ((pane) => visibleScreen(pane, env, true)),
    links: deps.links || createHandoffLinks(), cursor: deps.cursor || ((w) => captureCursor(w, env)),
    receipt: deps.receipt || hasReceipt, queued: deps.queued || queuedReceipt,
    ended: deps.ended || ((w) => Boolean(turnEnd(w, env)?.ended)),
    // Herdr 通知优先，它没开或报错时用 Windows 原生通知。
    show: deps.show || ((title, body) => {
      try { herdr('notification', 'show', title, '--body', body, '--sound', 'request'); return true; }
      catch { return windowsToast(title, body) === null; }
    }),
  };
}

// 锁和记录都按目录分开：记录一份，每个窗口一把锁，桌面通知一把锁。
function lane(rt, name) {
  const dir = path.join(rt.root, name);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'x');
}
// 同一 key 的记录：claimed 正在办，sending 可能已经送进窗口，finished / failed 是结果。
function ledger(rt) {
  const store = lane(rt, 'keys');
  return {
    claim: (id) => withControl(store, (db) => {
      const old = db.get(id);
      if (old && (old.how === 'woke' || old.state === 'sending')) return { old, fresh: false };
      if (old?.state === 'claimed' && rt.now() - old.at < STALE_CLAIM_MS) return { old, fresh: false };
      db.set(id, { ...old, state: 'claimed', at: rt.now() });
      return { old, fresh: true };
    }),
    get: (id) => withControl(store, (db) => db.get(id)),
    set: (id, value) => withControl(store, (db) => { db.set(id, { ...value, at: rt.now() }); }),
  };
}

// 按会话编号找主窗现在在哪。只认登记和原生会话编号，不按名字猜。
// 返回 { state: live|switching|unsure|gone, window, agent, moved }
export function locate({ client, sessionId }, { herdr, links }) {
  const agents = herdr('agent', 'list')?.result?.agents;
  if (!Array.isArray(agents)) throw Error('Herdr 没返回窗口清单');
  const open = agents.map((agent) => ({ agent, window: paneIdentity(agent) })).filter((x) => x.window);
  const at = (w) => open.filter((x) => x.window.client === w.client && x.window.sessionId === w.sessionId);
  let current = { client: canonicalClient(client), sessionId }, best = null, unknown = false;
  const seen = new Set();
  while (!seen.has(current.client + '/' + current.sessionId)) {
    seen.add(current.client + '/' + current.sessionId);
    const here = at(current);
    if (here.length > 1) return { state: 'unsure', why: '同一会话开在多个面板里' };
    if (here.length) best = { state: 'live', ...here[0], moved: seen.size > 1 };
    else unknown ||= open.some((x) => x.window.client === current.client && !x.window.sessionId);
    const next = links.find(current.sessionId)
      .filter((l) => l.closes && l.from.sessionId === current.sessionId && l.from.client === current.client)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
    if (!next) {
      // 换窗锁从开新窗前一直持有到登记写好，这期间别往旧窗里送。
      if (here.length && links.busy(here[0].window.paneId)) return { ...best, state: 'switching' };
      break;
    }
    current = next.to;
  }
  return best || (unknown ? { state: 'unsure', why: '有同类窗口认不出会话编号' } : { state: 'gone' });
}

// 返回 null 表示主窗收到了，{ uncertain } 表示送了但没核实到，字符串是没送的原因。
async function wake(rt, target, text, beforeSend, whenBusy) {
  if (!agentOf(target.client).window?.composer) return unsupported(target.client, '往窗口里投话');
  const pane = target.paneId;
  const readAgent = () => rt.herdr('agent', 'get', pane)?.result?.agent;
  let busy = false;
  const ready = () => {
    const a = readAgent();
    busy = a?.agent_status === 'working';
    return sameTerminal(paneIdentity(a), target) &&
      (whenBusy ? !inputBlocker(a, rt.box, () => rt.ended(target)) : idleEditor(a, rt.screen, true));
  };
  if (!ready()) return '主窗正忙、有草稿或在等选择';
  const cursor = rt.cursor(target);
  if (!cursor) return '找不到主窗的会话记录，送了也没法核实';
  await rt.sleep(400);
  if (!ready()) return '主窗刚有动静';
  // 沿用派活补充消息的标记：判断用户授权的代码知道这不是用户说的话。
  const marker = `[dispatch ${randomUUID()}]`;
  let sent = false, sentAt = 0;
  await beforeSend();
  try {
    await sendPromptToPane({
      pane, text: marker + '\n' + text, expected: target, readAgent, readScreen: rt.screen, sleep: rt.sleep,
      sendKeys: () => { throw Error('主窗出现交互提示'); },
      submitPrompt: (p, body) => {
        if (!ready()) throw Error('主窗刚有动静');
        sent = true; sentAt = rt.now();
        promptPane(rt.action, p, body);
      },
    });
  } catch (e) { if (!sent) return '没送成：' + String(e.message).slice(0, 120); }
  const result = await confirmDelivery({ ...rt, target, cursor, marker, text, sentAt, readAgent, whenBusy: busy && whenBusy });
  if (result.confirmed) return null;
  return { uncertain: '已送进主窗，但没核实到它收到' };
}

export async function deliver(args, deps = {}) {
  // 正文上限默认 2000；调用方自己知道正文能有多长时可以抬到 9000（窗口之间互发的话就是）
  const cap = Number.isSafeInteger(args?.limit) ? Math.min(Math.max(args.limit, TEXT_MAX), TEXT_CEILING) : TEXT_MAX;
  const text = checkText('提醒正文', args?.text, cap), key = checkText('key', args?.key, 300);
  const client = canonicalClient(args.client), sessionId = args.sessionId;
  if (!client || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(sessionId || '')) throw Error('要写明主窗的 client 和会话编号');
  if (![undefined, 'queue', 'now'].includes(args.whenBusy)) throw Error('whenBusy 只能是 queue 或 now');
  const rt = runtime(deps), book = ledger(rt), id = 'window/' + hash(key);
  const { old, fresh } = await book.claim(id);
  if (!fresh) {
    // 旧版登记里没有 delivery，按状态补出来：sending 可能已经送进去了，claimed 只是别处正在办，还没往窗口送
    const delivery = old.how === 'woke' ? 'received' : old.state === 'sending' ? 'sending' : 'claimed';
    return { how: 'toast', detail: delivery === 'sending' ? '同一条可能已经送进去了，不重复送' : '同一条正在送，这次没送出去',
      ...old.result, delivery };
  }

  let found, why, uncertain = false, moved = {};
  try {
    found = locate({ client, sessionId }, rt);
    for (let i = 0; i < 10 && found.state === 'switching'; i++) {
      await rt.sleep(2000);
      found = locate({ client, sessionId }, rt);
    }
    if (found.moved) {
      let tab;
      try { tab = rt.herdr('tab', 'get', found.window.tabId)?.result?.tab; } catch { /* 没有标签就用终端标题 */ }
      moved = { sessionId: found.window.sessionId, client: found.window.client, name: nameOf(found.agent, null, tab) };
    }
    if (found.state === 'live') {
      // 同一个窗口同时只送一条，后来的会看到它已在忙。
      const result = await withControl(lane(rt, hash(found.window.client, found.window.sessionId)),
        () => wake(rt, found.window, text, () => book.set(id, { ...old, state: 'sending' }), args.whenBusy));
      uncertain = Boolean(result?.uncertain);
      why = result?.uncertain ?? result;
    } else why = { gone: '主窗已不在，也没有续窗', switching: '主窗正在换窗' }[found.state] ?? found.why;
  } catch (e) { why = '没送成：' + String(e.message).slice(0, 160); }

  const result = { how: why == null ? 'woke' : found?.state === 'gone' ? 'gone' : 'toast',
    delivery: why == null ? 'received' : uncertain ? 'sending' : found?.state === 'gone' ? 'gone' : 'blocked',
    detail: (moved.sessionId ? `主窗已续窗到「${moved.name}」（会话 ${moved.sessionId}）。` : '') + (why ?? '主窗已收到'), ...moved };
  if (result.how !== 'woke' && !old?.result) {
    if (!rt.show(TITLE, text.slice(0, 300))) {
      // 可能已送进窗口的仍算送过；其余放开，让调用方再试。
      await book.set(id, { state: uncertain ? 'sending' : 'failed' });
      throw Error('主窗没叫醒，桌面通知也没弹出：' + result.detail);
    }
    result.detail += '，已弹桌面通知';
  }
  await book.set(id, { state: uncertain ? 'sending' : 'finished', how: result.how, result });
  return result;
}

export async function popup(args, deps = {}) {
  const title = checkText('标题', args?.title, 120), text = checkText('正文', args?.text, 2000), key = checkText('key', args?.key, 300);
  const rt = runtime(deps), book = ledger(rt), id = 'toast/' + hash(key);
  return withControl(lane(rt, 'toast'), async () => {
    if ((await book.get(id))?.state === 'finished') return true;
    if (!rt.show(title, text.slice(0, 300))) throw Error('桌面通知没弹出');
    await book.set(id, { state: 'finished' });
    return true;
  });
}

function inChild(mode, args, limit = LIMIT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SELF, mode],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', late = false;
    const timer = setTimeout(() => { late = true; child.kill(); }, limit);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      let reply;
      try { reply = JSON.parse(out.trim().split('\n').at(-1)); }
      catch { return reject(Error(late ? '通知超时' : '通知程序没返回结果：' + err.trim().slice(-200))); }
      if (reply.error) reject(Error(reply.error)); else resolve(reply.value);
    });
    child.stdin.end(JSON.stringify(args ?? {}));
  });
}
export const notifyWindow = (args) => inChild('window', args);
export const toast = (args) => inChild('toast', args);

if (isEntry(import.meta.url)) {
  let reply;
  try {
    const work = { window: deliver, toast: popup }[process.argv[2]];
    if (!work) throw Error('用法：echo <JSON> | node notify-window.mjs window|toast');
    reply = { value: await work(JSON.parse(fs.readFileSync(0, 'utf8'))) };
  } catch (e) { reply = { error: String(e.message || e).slice(0, 500) }; process.exitCode = 1; }
  console.log(JSON.stringify(reply));
}
