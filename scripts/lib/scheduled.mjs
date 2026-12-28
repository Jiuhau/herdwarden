// 计划任务里指向这份安装的有哪些。按任务里写的路径找，不靠 setup.json：不是向导登记的也要查到。
import path from 'node:path';
import { redirected } from '../../bin/setup/common.mjs';
import { powershell } from './powershell.mjs';

/** 和 scheduler/autostart.mjs 的 MARK 一样：说明是这句的才是管家自己登记的。 */
export const MARK = 'Agent 中控台后台调度程序：登录时启动';

const slash = (text) => text.replaceAll('\\', '/').toLowerCase();
export const mentions = (text, install) => slash(text).includes(slash(path.resolve(install)) + '/');

/** 真账号的全部计划任务里，动作指向这份安装的：[{ name, folder, command, ours }]。用户目录是临时指定的就不查。 */
export function installTasks(install) {
  if (redirected()) return [];
  let all;
  try {
    all = JSON.parse(powershell(`ConvertTo-Json -Compress @(Get-ScheduledTask|%{$t=$_;$t.Actions|?{$_.Execute}|%{[pscustomobject]@{name=$t.TaskName;folder=$t.TaskPath;description=[string]$t.Description;command="$($_.Execute) $($_.Arguments)"}}})`));
  } catch { throw new Error('查不到计划任务，没有动'); }
  return all.filter((t) => mentions(t.command, install)).map(({ description, ...t }) => ({ ...t, ours: description === MARK }));
}

export function removeTask({ name, folder }) {
  powershell('Unregister-ScheduledTask -TaskName $env:HM_NAME -TaskPath $env:HM_FOLDER -Confirm:$false', { HM_NAME: name, HM_FOLDER: folder });
}
