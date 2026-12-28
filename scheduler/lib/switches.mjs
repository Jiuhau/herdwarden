// 运行中随时能改的开关，存在数据目录的 switches.json，马上生效。没写过就按 settings，再按这里的默认。
import { agentOf, agentsWith } from '../../src/agents/index.mjs';
import { readSwitches, writeSwitches } from '../../src/switch-file.mjs';

export const SWITCHES = { 'auto-continue': 'autoContinue', 'auto-resume': 'autoResume', 'auto-switch': 'autoSwitch', patrol: 'patrol', 'patrol-send': 'patrolSend' };
export const SWITCH_LABELS = { 'auto-continue': '上下文快满时提醒续接、换会话', 'auto-resume': '中断后自动续跑', 'auto-switch': '额度用完时换号（含看板接力）', patrol: '窗口巡查', 'patrol-send': '窗口巡查真的发送（关着只记录）' };
export const SWITCH_CLIENTS = agentsWith('background');
// 这两个按客户端分别开关。单独改过的存在「键名 + Clients」里，键名本身是几家一起的值，旧代码也认
const BY_CLIENT = new Set(['auto-continue', 'auto-resume']);
export const byClient = (name) => BY_CLIENT.has(name);

/**
 * 看或改一个开关。按客户端的开关：给了 client 只管那一家；没给就几家一起改，看的时候都开才算开。
 * s 只用到 data（调度数据目录）和同名的默认值；不给就用管家配置里的数据目录。
 */
export function switchOn(s, name, enabled, client) {
  const key = SWITCHES[name], each = key + 'Clients', split = BY_CLIENT.has(name);
  if (enabled !== undefined) {
    writeSwitches((all) => {
      if (split && client) return { ...all, [each]: { ...all[each], [client]: enabled } };
      const { [each]: _, ...rest } = all;
      return { ...rest, [key]: enabled };
    }, s?.data);
  }
  const all = readSwitches(s?.data), common = all[key] ?? s?.[key];
  if (!split) return common ?? true;
  const one = (c) => all[each]?.[c] ?? common ?? !agentOf(c).background.autoOff;
  return client ? one(client) : SWITCH_CLIENTS.every(one);
}
