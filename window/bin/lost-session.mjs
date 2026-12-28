// 机器满载时，Herdr 自带的会话登记钩子会被 10 秒上限掐断（2026-12-25 22:24 实测），新窗回了话、Herdr 却不知道它是哪个会话。
// 这里拿自己核得到的证据把会话认回来，缺一样或认出不止一个就不认：
//   1. 账号目录里有这次启动之后才出现的会话记录，记录里只有这次投的那句话，话是启动之后投的，这一轮也答完了
//      （READY 探测还要有 READY 回复；启动命名那句带着这个窗口的名字，答完就算）
//   2. 这个会话没有被 Herdr 记在别的面板上
//      READY 探测哪个窗口投的都一样，又没有进程号可对的（Kimi）：还有别的新会话没写完或读不全，也不认，免得只看见别人那个
//   3. 这个面板下面有这次启动的客户端进程；账号目录按进程号登记会话的（window.sessionProcess），进程号也要对上
// 前后看两遍，两遍是同一个才算。面板是不是这次开的由调用方核（startNamedWindow 的 guard）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentOf } from '../../src/agents/index.mjs';
import { stamp } from '../../src/agents/common.mjs';
import { clientProcesses, creationMs, windowsProcessTree } from '../core/processes.mjs';
import { accountEnv, accountHome, agyCacheDir, client, currentHome, defaultAccount, sessionFiles } from './agents-registry.mjs';
import { claudeSessionRoots } from './claude-accounts.mjs';

/** 各家适配器找会话文件时要的几个位置。 */
export const places = (kind, account, { home, env }) => ({
  ownHome: () => accountHome(account || defaultAccount(kind), { home }), currentHome: () => currentHome(kind, { env, home }),
  roots: () => claudeSessionRoots(account, { env, home }), cacheDir: () => agyCacheDir({ home }) });

export function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
/** 磁盘上现有的会话编号（window.sessionIds 写明在哪、叫什么）。 */
export function sessionIdsOnDisk(kind, account, { home = os.homedir(), env = process.env } = {}) {
  const ids = new Set();
  const add = (dir, pattern, depth) => {
    for (const entry of entries(dir)) {
      if (entry.isDirectory() && depth > 0) add(path.join(dir, entry.name), pattern, depth - 1);
      else {
        const m = entry.name.match(pattern);
        if (m) ids.add(m[1]);
      }
    }
  };
  for (const where of agentOf(kind).window?.sessionIds?.(places(kind, account, { home, env })) ?? []) add(...where);
  return ids;
}

/** 某个账号启动前已有的会话：目录按这个账号的找，不按当前进程的。 */
export const knownSessions = (kind, account, { home = os.homedir(), env = process.env } = {}) =>
  sessionIdsOnDisk(kind, account, { home, env: { ...env, ...accountEnv(account, { env, home }) } });

const SLACK_MS = 2000; // 有的记录只精确到秒
const MAX_BYTES = 8 * 1024 * 1024; // 只有一句话的会话不会更大

/** 这个账号目录里的会话记录。写到一半、读不懂、不止一份的都不算。 */
function rowsOf(kind, home, id) {
  const found = agentOf(kind).window.logs?.([home], id, {}) ?? sessionFiles(kind, home, id);
  const files = [...new Set(found.filter((file) => fs.existsSync(file)).map((file) => fs.realpathSync.native(file)))];
  if (files.length !== 1 || !files[0].endsWith('.jsonl') || fs.statSync(files[0]).size > MAX_BYTES) return null;
  const text = fs.readFileSync(files[0], 'utf8');
  if (!text.endsWith('\n')) return null;
  try { return text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line)); } catch { return null; }
}

/** 这个会话是不是在答这句话：'yes'；'no' 不是；'unsure' 读不全，或问的是这句、还没答完。 */
function judge(kind, id, rows, { text, ready, since }) {
  const own = agentOf(kind).window;
  if (!rows?.length) return 'unsure';
  if (own.header && !own.header(rows[0], { sessionId: id })) return 'unsure';
  const at = rows.findIndex((row) => own.userText(row, true).trim() === text);
  if (at < 0) return rows.some((row) => own.said(row)?.text !== undefined) ? 'no' : 'unsure';
  if (!((own.at?.(rows[at]) ?? stamp(rows[at].timestamp ?? rows[at].created_at)) >= since - SLACK_MS)) return 'no';
  if (rows.some((row) => { const said = own.said(row)?.text; return said !== undefined && said.trim() !== text; })) return 'no';
  const after = rows.slice(at + 1);
  if (!after.some((row) => own.outcome(row, id) === 'complete')) return 'unsure';
  return !ready || after.some((row) => own.reply(row).split(/\r?\n/).some((line) => line.trim() === 'READY')) ? 'yes' : 'no';
}

/**
 * 认回这个面板的会话，返回 { id } 或 { why }。
 * known 是启动前磁盘上已有的会话编号，since 是启动的时刻；probe 是 { text, ready }：投的哪句话、是不是 READY 探测。
 */
export function findLostSession({ kind, account, paneId, known, since, probe, herdr, processes = windowsProcessTree, home = os.homedir(), env = process.env }) {
  const own = agentOf(kind).window, base = accountHome(account, { home });
  if (!base || !['sessionIds', 'said', 'userText', 'outcome', 'reply'].every((part) => own?.[part])) return { why: '这家的会话记录认不全' };
  const elsewhere = () => new Set(herdr('agent', 'list').result.agents.filter((agent) => agent.pane_id !== paneId).map((agent) => agent.agent_session?.value));
  const strict = probe.ready && !own.sessionProcess;
  const look = () => {
    const fresh = [...knownSessions(kind, account, { home, env })].filter((id) => !known.has(id))
      .map((id) => ({ id, is: judge(kind, id, rowsOf(kind, base, id), { ...probe, since }) })).filter(({ is }) => is !== 'no');
    if (!fresh.some(({ is }) => is === 'yes')) return [];
    const taken = elsewhere(), free = fresh.filter(({ id }) => !taken.has(id));
    return strict && free.some(({ is }) => is === 'unsure') ? null : free.filter(({ is }) => is === 'yes').map(({ id }) => id);
  };
  const unfinished = { why: '还有别的新会话没写完，分不出是哪个' };
  const before = look();
  if (!before) return unfinished;
  if (!before.length) return { why: '没找到这次启动后新出现、又答了这句话的会话记录' };
  const info = herdr('pane', 'process-info', '--pane', paneId)?.result?.process_info, all = info?.pane_id === paneId ? processes() : null;
  if (!all) return { why: '读不到面板里的进程' };
  const pids = clientProcesses(info, all, kind).filter((p) => creationMs(p.CreationDate) >= since - SLACK_MS).map((p) => p.ProcessId);
  if (!pids.length) return { why: '面板里没有这次启动的客户端进程' };
  const now = look();
  if (!now) return unfinished;
  const found = now.filter((id) => !own.sessionProcess || pids.includes(own.sessionProcess(base, id)));
  if (found.length > 1) return { why: `有 ${found.length} 个会话都对得上，分不出是哪个` };
  if (!found.length || !before.includes(found[0])) return { why: '会话记录和面板里的进程对不上' };
  return { id: found[0] };
}

/** 替被掐断的钩子把会话编号补报给 Herdr，参数和钩子报的一样。 */
export function reportSession(herdr, { kind, paneId, id }) {
  const source = client(kind)?.capabilities.herdrSource;
  if (!source) throw Error('总登记里没写这家的 herdrSource');
  herdr('pane', 'report-agent-session', paneId, '--source', source, '--agent', kind, '--seq', String(Date.now()),
    '--agent-session-id', id, '--session-start-source', 'startup');
}
