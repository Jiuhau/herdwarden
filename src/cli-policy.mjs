// AI 用的薄命令怎么判断一条 herdr 命令。
//
// 只管网关看不到的：换目标的参数、不走通信地址的本地操作、打开界面。
// 其余（关窗、发文字、分屏等）原样交给真正的 herdr，由网关判断，规则不写两份。
// Herdr 0.9.5 实测：--session 写在子命令后面一样生效，所以整条命令都要看，`--` 之后的除外。
import { explain } from './policy.mjs';

const TARGET = ['--session', '--machine', '--remote'];
const WITH_VALUE = [...TARGET, '--remote-keybindings'];
const HELP = ['--help', '-h'];
const INFO = [...HELP, '--version', '-V', '-v', '--default-config', '--skill'];

// 这几组不走（或不保证走）通信地址，只放行列出的只读子命令，其余按给出的类别拒绝。
const LOCAL = {
  session: { allow: ['list'], deny: { attach: 'attach', stop: 'close', delete: 'close' }, other: 'close' },
  server: { allow: [], other: 'server' },
  update: { allow: [], other: 'server' },
  channel: { allow: ['show'], other: 'server' },
  config: { allow: ['check'], other: 'server' },
  machine: { allow: ['list'], other: 'other_target' },
  integration: { allow: ['status'], other: 'plugin' },
};
// 走通信地址的组里，个别不经过网关的子命令。
const EXCEPT = {
  plugin: { install: 'plugin', uninstall: 'plugin', update: 'plugin' },
  agent: { attach: 'attach' },
  terminal: { attach: 'attach', session: 'attach' },
};
// 只在本地回答，网关没开也能用。
const OFFLINE = ['completion', 'help'];

const run = (gateway) => ({ action: 'run', gateway });

export function judgeCli(argv) {
  const end = argv.indexOf('--');
  const args = end < 0 ? argv : argv.slice(0, end);
  if (args.some((a) => TARGET.some((t) => a === t || a.startsWith(t + '=')))) return explain('other_target');

  let i = 0;
  while (i < args.length && args[i].startsWith('-') && !INFO.includes(args[i])) i += WITH_VALUE.includes(args[i]) ? 2 : 1;
  const [group, action] = args.slice(i);
  if (group === undefined) return explain('attach'); // 不带子命令会打开界面，甚至另起服务
  if (INFO.includes(group) || args.some((a) => HELP.includes(a))) return run(false);

  // server 这一组只放行重读配置。它发给正在运行的服务，走网关那一路（先确认网关在）
  if (group === 'server' && action === 'reload-config') return run(true);
  if (Object.hasOwn(LOCAL, group)) {
    const rule = LOCAL[group];
    if (rule.allow.includes(action)) return run(false);
    return explain(rule.deny?.[action] ?? rule.other);
  }
  if (EXCEPT[group]?.[action]) return explain(EXCEPT[group][action]);
  if (OFFLINE.includes(group) || (group === 'api' && action === 'schema') || (group === 'plugin' && action === 'config-dir')) return run(false);
  return run(true); // 包括以后新增、现在不认得的命令
}
