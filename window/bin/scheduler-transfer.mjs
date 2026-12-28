// 主窗换窗后，把新调度程序里的任务归属一起转走。自动交接和指定接管共用。
// 调度程序没在跑、没装、超时都只返回原因，不抛错，不影响交接；它投递时发现主窗已续窗，还会自己改一次归属。
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../scheduler/cli.mjs', import.meta.url));

export function schedulerCall(args, { cli = process.env.AGENT_SCHED_CLI || CLI, run = spawnSync, timeout = 10_000 } = {}) {
  try {
    if (!fs.existsSync(cli)) return { ok: false, reason: '没装调度程序' };
    const r = run(process.execPath, ['--no-warnings', cli, ...args, '--json'], { encoding: 'utf8', windowsHide: true, timeout });
    if (r.error) return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? '调度程序没响应' : String(r.error.message).slice(0, 160) };
    const value = JSON.parse(r.stdout);
    if (r.status !== 0 || value?.ok === false) return { ok: false, reason: String(value?.error?.message || '调用失败').slice(0, 160) };
    return { ok: true, value };
  } catch (e) { return { ok: false, reason: String(e.message).slice(0, 160) }; }
}

// { state: 'moved', moved, unread } 或 { state: 'skipped', reason }
export function transferTasks({ from, to, toName, toClient }, deps) {
  if (!from || !to || from === to) return { state: 'skipped', reason: '新旧会话编号不对' };
  const r = schedulerCall(['transfer', '--from', from, '--to', to, ...(toName ? ['--to-name', toName] : []),
    ...(toClient ? ['--to-client', toClient] : [])], deps);
  return r.ok ? { state: 'moved', moved: r.value.moved ?? 0, unread: r.value.unread ?? 0 } : { state: 'skipped', reason: r.reason };
}

// 某个主窗在调度程序里有几个任务；问不到算 0。
export function schedulerTaskCount(session, deps) {
  const r = schedulerCall(['list', '--parent', session], deps);
  return r.ok && Array.isArray(r.value) ? r.value.length : 0;
}
