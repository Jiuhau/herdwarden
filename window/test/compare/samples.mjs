// 新旧对比用的样本：屏幕和进程树，照各家程序的画法编的，加几屏只有测试用语、去掉了账号和窗口名的真机读屏。不含用户的对话。
// 加一家 AI，在 SCREENS 和 TREES 里各补几条：空闲、有草稿、在干活、排着队、停在选择上、启动提示，和它一个窗口平常挂着的进程。
import { stripVTControlCharacters as plain } from 'node:util';
import { agyRow, agyScreen, codexScreen, dim, kimiScreen, realScreen } from '../queue-screens.mjs';

const RULE = '─'.repeat(80);
const claude = (composer, below = ['  ⏵⏵ auto mode on (shift+tab to cycle)'], above = ['● 做完了。', '']) => [...above, RULE, composer, RULE, ...below, ''].join('\n');
const claudeAsk = (title, options, below = []) => ['╭─ Claude Code ─╮', '', title, '', ...options.map((text, n) => `${n ? ' ' : '❯'} ${n + 1}. ${text}`), '', ...below, ''].join('\n');
const codexBusy = (line, composer = 'Ask Codex to do anything') => ['• 先看一下。', '', line, '', `\x1b[1m›\x1b[0m ${dim(composer)}`, '', dim('  gpt-sample medium · /tmp/project'), ''].join('\n');
const kimiOver = (...lines) => [...lines, ...kimiScreen([]).split('\n')].join('\n');
const kimiModal = (picked) => ['● 做完了。', '', '─'.repeat(40), 'This session has been idle for 2 hours and is ~120k tokens.', '↑↓ navigate · Enter select · Esc cancel', 'Cache expired',
  'The next message re-sends the entire history at full price.', ...['Compact and continue', 'Start a new session', 'Continue as-is', "Don't ask me again"].map((text, n) => (n === picked ? '❯ ' : '  ') + text), '─'.repeat(40), ''].join('\n');

/** agy 排队的话要和它日志里还没发出去的原文对，屏幕样本里的就是这几句。 */
export const LOGGED = ['先跑测试', '第一行\n第二行'];

export const SCREENS = {
  'claude 空闲': claude('❯'),
  'claude 草稿': claude('❯ 帮我看看这个'),
  'claude 几行草稿': claude('❯ 第一行\n  第二行'),
  'claude 在干活': claude('❯', ['  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'], ['✻ Doing… (12s)', '']),
  'claude 在压缩': claude('❯', ['  ⏵⏵ auto mode on · esc to interrupt'], ['✻ Compacting conversation… (8s)', '']),
  'claude 排着队': claude(`❯ ${dim('Press up to edit queued messages')}`, ['  ⏵⏵ auto mode on · esc to interrupt'], ['✻ Doing… (12s)', '', '  ❯ 排队的一句', '']),
  'claude 灰色示例': claude(`❯ ${dim('Try "fix the tests"')}`),
  'claude 再试一次': claude(`❯ ${dim('Send a message to try again')}`),
  'claude 要批准': [claude('❯'), 'Bash command', '  npm test', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', '', ' Esc to cancel · Tab to amend', ''].join('\n'),
  'claude 菜单盖着': claude('❯', ['  Select a model', '❯ 1. Opus', '  2. Sonnet', ' Enter to confirm · Esc to go back']),
  'claude 详细记录': claude('❯', ['  Showing detailed transcript · ctrl+o to toggle']),
  'claude 启动 信任': claudeAsk('Quick safety check: is this a project you trust?', ['Yes, I trust this folder', 'No, exit']),
  'claude 启动 登录': claudeAsk('Select login method:', ['Subscription', 'Console']),
  'claude 启动 条款': claudeAsk('Updates to Consumer Terms', ['Accept', 'Not now']),
  'claude 启动 权限': claudeAsk('WARNING: Claude Code running in Bypass Permissions mode', ['No, exit', 'Yes, I accept']),
  'claude 启动 密钥': claudeAsk('Detected a custom API key in your environment', ['Yes', 'No']),
  'claude 启动 MCP': claudeAsk('New MCP server found in .mcp.json', ['Use this server', 'Skip']),
  'claude 启动 引用': claudeAsk('Allow external CLAUDE.md file imports?', ['Yes', 'No']),
  'claude 启动 首次': claudeAsk('Choose the text style that looks best', ['Dark', 'Light']),
  'claude 启动 接着聊': claudeAsk('This session is large', ['Resume from summary', 'Resume full session']),
  'codex 空闲': codexScreen([]),
  'codex 草稿': codexScreen([], { composer: '帮我看看这个' }),
  'codex 排一条': codexScreen([['先跑测试']]),
  'codex 排两条': codexScreen([['先跑测试'], ['第一行', '第二行']]),
  'codex 排得很长': codexScreen([['一'.repeat(46), '二'.repeat(46), '…']]),
  'codex 插话没用上': codexScreen([['换个写法']], { head: 'Messages to be submitted after next tool call' }),
  'codex 这轮结束再交': codexScreen([['换个写法']], { head: 'Messages to be submitted at end of turn' }),
  'codex 只剩提示行': codexScreen([['看图 [Image #1]']], { tip: null }),
  'codex 在干活': codexBusy('• Working (1m 12s • esc to interrupt)'),
  'codex 后台终端': codexBusy('• Working (12s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close'),
  'codex 只剩后台终端': codexBusy('2 background terminals running · /ps to view · /stop to close'),
  'codex 要批准': ['• Working (12s • esc to interrupt)', '', 'Would you like to run the following command?', '› 1. Yes, proceed', '  2. No, and tell Codex what to do', ''].join('\n'),
  'codex 启动 信任': ['Do you trust the contents of this directory?', '› 1. Trust and continue', '  2. Quit', ''].join('\n'),
  'codex 启动 登录': ['Welcome to Codex', '› 1. Sign in with ChatGPT', '  2. Provide your own API key', ''].join('\n'),
  'codex 启动 钩子': ['Hooks need review', '› 1. Review', '  2. Skip', ''].join('\n'),
  'codex 启动 更新': ['Update available! 1.0 -> 1.1', '› 1. Update now', '  2. Skip', ''].join('\n'),
  'codex 启动 换型号': ['Codex just got an upgrade', '› 1. Try new model', '  2. Use existing model', ''].join('\n'),
  'agy 空闲': agyScreen([]),
  'agy 草稿': agyScreen([]).replace('\n>\n', '\n> 帮我看看\n'),
  'agy 排两条': agyScreen(LOGGED.map(agyRow), { hint: true }),
  'agy 对不上的折叠行': agyScreen(['▸ 想了一会儿', ...LOGGED.map(agyRow)], { hint: true }),
  'agy 排着的读不出是哪句': agyScreen([agyRow('日志里没有的一句')], { hint: true }),
  'agy 在干活': ['▸ 想了一会儿', '', '─── esc to cancel ' + '─'.repeat(60), '>', RULE, 'Gemini 4 Neon（high）', ''].join('\n'),
  'agy 启动 信任': ['Do you trust the contents of this project?', '> Yes, I trust this folder', '  No, exit', ''].join('\n'),
  'agy 启动 登录': ['You are currently not signed in.', '> Sign in with Google', ''].join('\n'),
  'kimi 空闲': kimiScreen([]),
  'kimi 草稿': kimiScreen([]).replace('│ >  ', '│ > 看'),
  'kimi 排两条': kimiScreen(LOGGED.map((text) => text.replace('\n', ' '))),
  'kimi 压缩后再发': kimiScreen(['先跑测试'], '↑ to edit · will send after compaction'),
  'kimi 在压缩': kimiOver('● Compacting context...', ''),
  'kimi 等第二下 Esc': kimiScreen([]) + 'Press Esc again to interrupt\n',
  'kimi 缓存过期 选压缩': kimiModal(0),
  'kimi 缓存过期 选照旧': kimiModal(2),
  'kimi 启动 信任': ['Trust this project?', '❯ Trust and continue', '  Exit', ''].join('\n'),
  'pi 启动 信任': ['Trust project folder?', 'This allows pi to load .pi settings and resources', ''].join('\n'),
  // 真机读屏，去掉了账号、目录和窗口名
  ...Object.fromEntries(['agy-idle', 'agy-queued', 'codex-idle-after-queue', 'codex-idle-warning', 'codex-steer-waiting'].map((name) => ['存档 ' + name, realScreen(name)])),
};

/** 一屏派生出一批：去掉样式、少一行、空一行、上下两行对调、上面滚掉几行。 */
export function* screensFrom(name, text) {
  yield [name, text];
  yield [name + ' 去样式', plain(text)];
  const lines = text.split('\n'), with_ = (n, count, ...more) => [...lines.slice(0, n), ...more, ...lines.slice(n + count)].join('\n');
  for (let n = 0; n < lines.length; n++) {
    yield [`${name} 少第 ${n} 行`, with_(n, 1)];
    if (lines[n].trim()) yield [`${name} 空第 ${n} 行`, with_(n, 1, '')];
    if (n + 1 < lines.length && lines[n] !== lines[n + 1]) yield [`${name} 对调第 ${n} 行`, with_(n, 2, lines[n + 1], lines[n])];
    if (n && n % 3 === 0) yield [`${name} 滚掉 ${n} 行`, lines.slice(n).join('\n')];
  }
}

// ---- 进程树。{ROOT} 是管家自己的目录，{AGENTS} 是公共脚本目录，各版本载入时换成自己的 ----
const NODE = '"C:/Program Files/nodejs/node.exe"', SHELL = 1000;
const STAMP = '20261206212200.000000+480';
/** rows：[编号, 上一级, 程序名, 命令行]；front 是面板前台的编号。 */
const tree = (front, ...rows) => ({ info: { shell_pid: SHELL, foreground_processes: front.map((pid) => ({ pid })) },
  list: [[SHELL, 1, 'pwsh.exe', 'pwsh'], ...rows].map(([ProcessId, ParentProcessId, Name, CommandLine]) => ({ ProcessId, ParentProcessId, Name, CommandLine, CreationDate: STAMP })) });
/** 每家窗口平常都挂着的服务。 */
const services = (parent) => [
  [2000, parent, 'node.exe', `${NODE} {AGENTS}/bin/rea.mjs mcp`], [2001, 2000, 'node.exe', `${NODE} {AGENTS}/packages/rea/1.0.0/rea.mjs`],
  [2002, parent, 'node.exe', `${NODE} X:/tools/claude-mem/mcp-server.mjs`], [2003, parent, 'node.exe', `${NODE} {ROOT}/scheduler/agent-control.mjs`],
  [2004, parent, 'cua-driver.exe', '"X:/tools/cua-driver/1.0/cua-driver.exe" mcp --direct'], [2005, parent, 'python.exe', '"X:/py/python.exe" -m wechat_mcp'],
  [2006, parent, 'python.exe', '"X:/glow-helper/env/Scripts/python.exe" -u "X:/glow-helper/server.py"'], [2007, 2006, 'python.exe', '"X:/py/python.exe" -u "X:/glow-helper/server.py"'],
  [2008, parent, 'conhost.exe', 'conhost 0x4']];
const direct = (exe, ...more) => tree([1100], [1100, SHELL, exe, exe + ' -n x'], ...services(1100), ...more);
const gateway = (id, ...below) => tree([1100], [1100, SHELL, id + '.exe', id], [1101, 1100, 'node.exe', `${NODE} {ROOT}/launcher/entry.mjs ${id}`], ...below);
export const TREES = {
  'claude 直接起': direct('claude.exe', [2100, 1100, 'claude.exe', 'rg --ant-search-server']),
  'claude 换过名的程序': direct('claude-demo.exe', [2100, 1100, 'claude.exe', '"rg" --ant-search-server']),
  'claude 经网关': gateway('claude', [1102, 1101, 'claude.exe', 'claude'], ...services(1102)),
  'claude 经网关和 cmd': gateway('claude', [1102, 1101, 'cmd.exe', 'cmd /d /s /c X:\\bin\\claude.cmd ^"-n^"'], [1103, 1102, 'claude.exe', 'claude'], ...services(1103)),
  'codex npm 装的': tree([1100], [1100, SHELL, 'node.exe', `${NODE} X:/npm/node_modules/@openai/codex/bin/codex.js`], [1101, 1100, 'codex.exe', 'codex'], [2100, 1101, 'codex-code-mode-host.exe', 'codex-code-mode-host'], ...services(1101)),
  'codex 直接起': direct('codex.exe', [2100, 1100, 'codex-code-mode-host.exe', 'codex-code-mode-host']),
  'codex 经网关和 npm': gateway('codex', [1102, 1101, 'node.exe', `${NODE} X:/npm/node_modules/@openai/codex/bin/codex.js`], [1103, 1102, 'codex.exe', 'codex'], ...services(1103)),
  'agy 经 cmd': tree([1100], [1100, SHELL, 'cmd.exe', 'cmd.exe /c "X:/tools/agy/agy.cmd"'], [1101, 1100, 'agy.exe', null], ...services(1101)),
  'agy 经网关': gateway('agy', [1102, 1101, 'cmd.exe', 'cmd /c X:/tools/agy/agy.cmd'], [1103, 1102, 'agy.exe', 'agy'], ...services(1103)),
  'kimi 直接起': direct('kimi.exe'),
  'kimi 经网关': gateway('kimi', [1102, 1101, 'kimi.exe', 'kimi'], ...services(1102)),
  '只剩命令行': tree([SHELL]),
  '命令行里在跑东西': tree([SHELL], [1100, SHELL, 'python.exe', 'python long.py']),
};
const NAMES = ['claude.exe', 'codex.exe', 'agy.exe', 'kimi.exe', 'node.exe', 'cmd.exe'];
/** 一棵进程树派生出一批：少一个、命令行读不到、多挂一个在跑的活、换个程序名、直接挂到外壳下、没有创建时间。 */
export function* treesFrom(name, { info, list }) {
  yield [name, { info, list }];
  const put = (n, change) => ({ info, list: list.map((proc, i) => (i === n ? { ...proc, ...change } : proc)) });
  for (const [n, proc] of list.entries()) {
    yield [`${name} 少 ${proc.ProcessId}`, { info, list: list.toSpliced(n, 1) }];
    yield [`${name} ${proc.ProcessId} 读不到命令行`, put(n, { CommandLine: null })];
    yield [`${name} ${proc.ProcessId} 没有创建时间`, put(n, { CreationDate: null })];
    yield [`${name} ${proc.ProcessId} 下面在跑活`, { info, list: [...list, { ProcessId: 9000, ParentProcessId: proc.ProcessId, Name: 'python.exe', CommandLine: 'python long.py', CreationDate: STAMP }] }];
    if (proc.ProcessId !== info.shell_pid) yield [`${name} ${proc.ProcessId} 挂到外壳下`, put(n, { ParentProcessId: info.shell_pid })];
    for (const Name of NAMES) if (Name !== proc.Name) yield [`${name} ${proc.ProcessId} 换成 ${Name}`, put(n, { Name })];
  }
}
