// 往额度账本里记一笔「派了一个独立窗口」。记不上不影响开窗，只把原因说出来。
import { spawnSync } from 'node:child_process';
import { quotaCommand } from './settings.mjs';

export function recordDispatched({ account, category, task, note }, say, run = spawnSync) {
  const result = run(...quotaCommand(['record', '--account', account, '--category', category, '--outcome', 'dispatched', '--source', 'dispatch', '--task', task, `--note=${note}`]),
    { encoding: 'utf8', windowsHide: true, timeout: 8000, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
  if (result.status !== 0) say(`ai-pool 记账失败 ${account}：${result.error?.code || result.status}`);
}
