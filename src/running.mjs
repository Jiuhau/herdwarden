// 这份安装起的三样常驻服务（网关、中控台页面接口、后台调度）各在哪。停它们、换它们、问它们之前都从这里取，不猜端口。
//
// 页面接口和调度占到端口后，在自己的数据目录写 running.json：{ pid, port, tokenFile }，正常退出时删。
// 网关的地址由数据目录算出来，gateways\<编号>\gateway.json 就是它的记录。
// 没有记录就是没有在跑的，不发任何请求：默认端口上的那个可能是电脑上装的另一份。
import fs from 'node:fs';
import path from 'node:path';
import { replaceFile } from './files.mjs';
import { denied, gatewayStatus, knownUpstreams } from './supervisor.mjs';

const FILE = 'running.json';
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/** 端口占到以后调用。dir 是这个服务自己的数据目录。返回退出时要调的函数，只删自己写的那份。 */
export function announce(dir, { port, tokenFile }) {
  const file = path.join(dir, FILE);
  replaceFile(file, JSON.stringify({ pid: process.pid, port, tokenFile }, null, 2) + '\n');
  return () => { if (read(file)?.pid === process.pid) fs.rmSync(file, { force: true }); };
}

/** 一个服务自己记的 { pid, port, tokenFile }；没记、写得不对、令牌不在它自己目录里，都当没有。 */
export function announced(dir, tokenDirs = [dir]) {
  const row = read(path.join(dir, FILE));
  if (!Number.isInteger(row?.pid) || !Number.isInteger(row.port) || typeof row.tokenFile !== 'string') return null;
  const at = path.dirname(path.resolve(row.tokenFile)).toLowerCase();
  return tokenDirs.some((x) => path.resolve(x).toLowerCase() === at) ? row : null;
}

/** 页面接口自己的数据目录：令牌、日志、running.json 和旧页面的备份都在这里。 */
export function pageDir(home) {
  const own = read(path.join(home, 'console.json'))?.stateDir;
  return typeof own === 'string' && path.isAbsolute(own) ? own : path.join(home, 'console');
}

/**
 * 三样现在各记了什么：[{ kind, pid, … }]。网关在、但问不到它的，pid 是 null，带 blocked（为什么）和 denied（是不是权限不够）：不能当成没在跑。
 * data 是调度的数据目录，pageTokens 是页面接口的令牌可能在的目录。
 */
export async function recorded({ home, data, pageTokens = [], env = process.env }) {
  const out = [], page = pageDir(home);
  const one = (kind, row) => row && out.push({ kind, ...row });
  one('page', announced(page, [page, ...pageTokens]));
  one('scheduler', announced(data));
  for (const upstream of knownUpstreams(home)) {
    try {
      const status = await gatewayStatus(upstream, { ...env, HERDWARDEN_HOME: home });
      if (status) one('gateway', { pid: status.pid, upstream, build: status.build ?? null });
    } catch (e) { one('gateway', { pid: null, upstream, build: null, blocked: e.message, denied: denied(e) }); }
  }
  return out;
}

/**
 * 记录里的进程，确实是从这份安装起的同一种服务才留下。own 是 scripts/lib/processes.mjs 的 ownProcesses 给的。
 * 问不到的网关按它命令行里写的 Herdr 地址配上进程；进程在、却没答话也没报错的，补一条，免得显示成没在跑。
 */
export function confirmed(rows, own) {
  const watchers = own.filter((p) => p.kind === 'gateway' && p.upstream), of = (upstream) => watchers.find((p) => path.resolve(p.upstream).toLowerCase() === path.resolve(upstream).toLowerCase());
  const kept = rows.flatMap((row) => (row.blocked ? [{ ...row, pid: of(row.upstream)?.pid ?? null }] : own.some((p) => p.pid === row.pid && p.kind === row.kind) ? [row] : []));
  const silent = watchers.filter((p) => !kept.some((row) => row.kind === 'gateway' && (row.pid === p.pid || path.resolve(row.upstream).toLowerCase() === path.resolve(p.upstream).toLowerCase())));
  return [...kept, ...silent.map((p) => ({ kind: 'gateway', pid: p.pid, upstream: p.upstream, build: null, blocked: '进程在，但没有回应', denied: false }))];
}

/** 按记录发一个请求。令牌读不到就不发。返回 { ok, status, body }，连不上返回 null。 */
export async function request({ port, tokenFile }, route, body = {}, timeout = 5000) {
  let token;
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { return null; }
  if (!token) return null;
  try {
    const reply = await fetch(`http://127.0.0.1:${port}/${route}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
    return { ok: reply.ok, status: reply.status, body: await reply.json().catch(() => null) };
  } catch { return null; }
}
