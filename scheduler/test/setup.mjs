// 测试用的管家数据目录，要排在被测模块前面导入。
// 只有 Python 和 Paseo 程序在哪照抄本机配置（先看 HERDWARDEN_HOME 和仓库自己的 local.json，没有就用装好的那份），起的都是测试自己的进程；
// 账号名单、公共脚本、启动入口、Herdr、数据目录、端口、线路、分工全是测试值，找不到真的那份。isolation.test.mjs 守着。
// 唯一的例外是升级自检里的线路检查（../check/route.test.mjs）：它照本机登记的入口做副本、换成假程序跑，自己写明了才给。
import fs from 'node:fs';
import path from 'node:path';
import { configFile, loadConfig } from '../../src/config.mjs';
import { readPointer } from '../../src/pointer.mjs';
import { inTemp, sweep, tempDir } from './temp.mjs';
import { hideReal } from './hide-real.mjs';

function machine() {
  if (process.env.HERDWARDEN_HOME || fs.existsSync(configFile())) return loadConfig();
  try { return loadConfig({ ...process.env, HERDWARDEN_HOME: JSON.parse(fs.readFileSync(path.join(readPointer().install, 'local.json'), 'utf8')).home }); }
  catch { return loadConfig(); }
}
const own = machine(), { paseoRoot, python } = own.scheduler, local = process.env.SCHED_TEST_LOCAL === '1';
export const home = tempDir('home');
export const LINE = { name: '专线', stable: 4, hint: '请看一下专线窗口。', blocked: '^\\[claude\\] 专线(?:没连上|通道没好)[^\\r\\n]*已阻止启动，不走别的线路。' };
const at = (name) => path.join(home, name);
// 窗口那边认会话要有客户端登记；只有四家的样子，没有账号、没有程序位置
const client = (id, source = id) => ({ id, label: id, capabilities: { dispatch: true, homeEnv: null, herdrSource: 'herdr:' + source, efforts: [], effortFlag: false, defaultModel: 'fake' }, models: [{ id: 'fake', efforts: [] }], modelSource: 'static' });
fs.writeFileSync(at('accounts.json'), JSON.stringify({ schema: 1, clients: [client('claude'), client('codex'), client('agy', 'antigravity_cli'), client('kimi')], accounts: [] }));
// 线路检查拿到的也是一份拷贝：读名单会在旁边留备份，不能留到真的那份旁边
if (local) try { fs.copyFileSync(own.registry.file, at('accounts.json')); } catch {} // 本机没有名单
// 窗口那边先认公共目录里的总登记，不写明就是用户目录下真的那份
if (!local) fs.writeFileSync(at('window.json'), JSON.stringify({ agents: at('agents') }));
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
  registry: { ...(local && own.registry), file: at('accounts.json') },
  lines: { ...(local && own.lines), vpn: { clients: { claude: { tunnel: { port: 1 }, wait: LINE } } } },
  scheduler: {
    paseoRoot, python, herdr: at('没有/herdr.exe'), agents: at('agents'), launchers: at('launchers'),
    ...(local && { agents: own.scheduler.agents, launchers: own.scheduler.launchers, check: own.scheduler.check }), paseoPort: 1, apiPort: 1,
    categoryClients: { ui: ['agy', 'codex', 'kimi'], frontend: ['agy', 'codex', 'kimi'], reverse: ['agy', 'kimi', 'codex'], default: ['codex', 'kimi', 'agy'] },
    categoryClientNote: 'Kimi 接中等和简单的活；Claude 按总登记的权限优先派。',
    modelTiers: {
      agy: { hard: '^gemini-4-neon(?:-|$)', daily: '^gemini-(?:helium|pro-orchestrator)(?:-|$)' },
      claude: { hard: '^opus$', daily: '^(?:sonnet|claude-opus-5)$', fast: '^haiku$' },
      codex: { hard: '-astra(?:-|$)', daily: '^gpt-6[.]2-sol$' },
      kimi: { hard: '^(?:kimi-code/)?k3[.]1-pro$', daily: '^(?:kimi-code/)?(?:k3|kimi-for-coding)$' },
    },
  },
}));
// 跑测试的会话多半开在真的 Herdr 里：带来的地址、账号名单全去掉，换成连不上的。默认地址在 APPDATA 底下，一起换掉
const ours = (key) => /^AGENT_SCHED_/i.test(key) || (key === 'AGENTS_REGISTRY_FILE' && inTemp(process.env[key])); // 用例自己写明的那份名单
for (const key of Object.keys(process.env)) if (/^(?:HERDR|HERDWARDEN(?!_WRITE_GUARD$)|DISPATCH|AI_POOL|AGENTS?)_/i.test(key) && !ours(key)) delete process.env[key];
process.env.HERDWARDEN_HOME = home;
if (!local) Object.assign(process.env, { HERDR_SOCKET_PATH: at('没有/herdr.sock'), HERDR_BIN_PATH: at('没有/herdr.exe'), APPDATA: at('appdata') });
if (!local) hideReal(); // 线路检查自己在 PATH 最前面放诱饵
await sweep(); // 要在上面换好数据目录之后：停残留的底座时会载入被测模块
