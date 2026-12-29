// 缺什么的检查、Herdr 自带的状态集成、登录自启。
import fs from 'node:fs';
import path from 'node:path';
import { agentList, agentOf } from '../../src/agents/index.mjs';
import { INSTALL, envKey, realHerdr } from '../../src/channel.mjs';
import { needsBash } from '../../src/launcher.mjs';
import { findProgram, run, within } from './common.mjs';
import { target } from './mcp.mjs';

const paseoVersion = () => JSON.parse(fs.readFileSync(path.join(INSTALL, 'scheduler', 'paseo', 'package.json'), 'utf8')).dependencies['@getpaseo/cli'];
export const paseoReady = (root) => ['install.json', 'verified.json'].map((name) => fs.existsSync(path.join(root, paseoVersion(), name)));

export function herdrProgram(ctx) {
  try { return realHerdr(ctx.env).bin ?? ctx.config.scheduler.herdr; } catch { return ctx.config.scheduler.herdr ?? findProgram('herdr', ctx.env); }
}

/** 只检查，不替用户装。每条带 use（哪项功能要它）、lost（没有会怎样）、how（装法）。 */
export async function checks(ctx) {
  const script = (name) => `node "${path.join(INSTALL, 'scheduler', name)}"`;
  const out = [];
  const add = (name, use, ok, lost, how, note = '') => out.push({ name, use, ok: Boolean(ok), note, lost, how });
  const node = process.versions.node;
  const [nodeMajor, nodeMinor] = node.split('.').map(Number); // import.meta.main 从 24.2 才有
  add('Node.js 24.2 以上', '全部', nodeMajor > 24 || (nodeMajor === 24 && nodeMinor >= 2), '管家跑不起来', 'winget install OpenJS.NodeJS', node);
  // 起账号的启动入口时，只有 bash 脚本才要它。向导自己写的入口是 .cmd 和 .ps1，用不着
  const scripts = (ctx.launchers ?? []).filter(needsBash);
  if (scripts.length) add('Git Bash', '读启动入口是 bash 脚本的账号', (await import('../../window/lib/settings.mjs')).gitBash(ctx.env) !== 'bash', `这几个启动入口是 bash 脚本，读它们的额度和型号要用：${scripts.join('、')}`, 'winget install Git.Git');
  add('PowerShell 7', 'Claude 的后台派活、开窗和读额度', findProgram('pwsh', ctx.env), '后台派活和开窗开不了 Claude，也读不到它的额度', 'winget install Microsoft.PowerShell');
  // 商店那个占位的 python.exe 一运行就弹商店，不算装了
  const path3 = (ctx.env[envKey(ctx.env, 'PATH')] ?? '').split(path.delimiter).filter((d) => !/[\\/]WindowsApps[\\/]?$/i.test(d)).join(path.delimiter);
  const python = ctx.config.scheduler.python ?? findProgram('python', { PATH: path3 });
  let version = '';
  if (python) try { version = (await run(python, ['-I', '-B', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], ctx.env, 20_000)).trim(); } catch {}
  const [major, minor] = version.split('.').map(Number);
  add('Python 3.11 以上', '后台派活', major > 3 || (major === 3 && minor >= 11), '后台派活用不了', 'winget install Python.Python.3.13', version);
  add('Herdr', '网关、开窗、状态集成', herdrProgram(ctx), '开窗、关窗、状态集成用不了，也没有误操作可拦', '装原版 Herdr，见 https://herdr.dev');
  for (const { id, setup } of agentList.filter((a) => a.setup)) add(setup.name, '派这一家', ctx.found[id], '派不了这一家，至少要有一家', setup.how);
  const [installed, verified] = paseoReady(ctx.config.scheduler.paseoRoot);
  add('Paseo（后台派活的底座）', '后台派活', installed && verified, '后台派活用不了', `${script('install-paseo.mjs')}，再 ${script('check-paseo.mjs')}`, installed && !verified ? '装了还没自检' : '');
  return out;
}

const integrationOf = (client) => agentOf(client).integration;

/** Herdr 自己报的状态：{ state, file }；这版 Herdr 没有这一家返回 null。 */
async function integrationState(herdr, id, env) {
  // 一行像「claude: current (v11) (C:\…\herdr-agent-state.ps1)」，最后那对括号里才是路径
  const line = (await run(herdr, ['integration', 'status'], env)).match(new RegExp(`^${id}:\\s*(.+?)\\s*\\(([A-Za-z]:.+)\\)\\s*$`, 'm'));
  return line && { state: line[1], file: line[2] };
}

export async function integrationItems(ctx, registry) {
  const herdr = herdrProgram(ctx), items = [], seen = new Set();
  for (const account of registry.accounts) {
    if (!account || typeof account.home !== 'string') continue;
    const client = account.client, id = integrationOf(client)?.id;
    if (!id || !ctx.found[client]) continue;
    const key = `integration:${client}:${path.resolve(account.home).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = { step: 'integration', key, name: `${account.label ?? client}（${account.home}）`, state: 'unsure' };
    items.push(item);
    if (!herdr) { item.say = '没找到 Herdr，跳过'; continue; }
    const to = target(client, account.home, ctx);
    if (integrationOf(client).onlyDefault && !to.official) { item.say = 'Herdr 的集成只认默认账号目录，这个账号不装'; continue; }
    let now;
    try { now = await integrationState(herdr, id, to.env); } catch (e) { item.say = `问不到 Herdr 的状态，不改：${e.message}`; continue; }
    if (!now) { item.say = `这版 Herdr 没有 ${id} 的集成`; continue; }
    if (!within(now.file, account.home)) { item.say = `Herdr 会装到 ${now.file}，不在这个账号目录里，不改`; continue; }
    if (now.state.startsWith('current')) { item.state = 'done'; item.say = `已装好当前版本，不改`; continue; }
    const fresh = now.state === 'not installed';
    if (fresh && ctx.record.get(key)) { item.say = '装过（或装到一半失败）之后 Herdr 说没装，不重新装。要重装先运行 undo --apply'; continue; }
    item.state = 'add';
    item.old = !fresh;
    item.say = `运行 herdr integration install ${id}，写到 ${now.file}${fresh ? `。撤销：herdr integration uninstall ${id}` : '（现在是旧版，升级；卸载时不去掉）'}`;
    item.apply = async () => {
      // 先记再装：装了一半的也要撤得掉
      if (fresh) ctx.record.put({ kind: 'integration', key, client, home: account.home });
      await run(herdr, ['integration', 'install', id], to.env);
      const after = await integrationState(herdr, id, to.env);
      if (!after?.state.startsWith('current')) throw new Error(`装完 Herdr 仍说 ${after?.state ?? '没有这一项'}`);
      return null;
    };
  }
  return items;
}

export async function integrationUndo(record, ctx) {
  const herdr = herdrProgram(ctx), { id } = integrationOf(record.client);
  if (!herdr) throw new Error('没找到 Herdr，状态集成没去掉');
  const env = target(record.client, record.home, ctx).env;
  if ((await integrationState(herdr, id, env))?.state === 'not installed') return `${id} 的状态集成本来就没有了（${record.home}）`;
  if (ctx.dry) return `会去掉 ${id} 的状态集成（${record.home}）`;
  await run(herdr, ['integration', 'uninstall', id], env);
  return `去掉了 ${id} 的状态集成（${record.home}）`;
}

// 计划任务是整个账号一份。ctx.autostart 不给时用真的那个模块
const autostartModule = async (ctx) => ctx.autostart ?? await import('../../scheduler/autostart.mjs');

export async function autostartItems(ctx) {
  const item = { step: 'autostart', key: 'autostart', name: '后台调度程序', state: 'unsure' };
  if (ctx.redirected && !ctx.autostart) { item.say = '用户目录是临时指定的，计划任务仍是真账号的，不碰'; return [item]; }
  let module, now;
  try { module = await autostartModule(ctx); now = await module.status(); }
  catch (e) { item.say = `查不到计划任务，不改：${e.message}`; return [item]; }
  const wanted = module.plan();
  if (now) {
    if (now.description !== module.MARK) item.say = `已有同名的计划任务 ${module.TASK}，不是这里装的，不改`;
    else if (now.arguments !== wanted.arguments) item.say = `已经有登录自启，跑的是另一处的程序，不改：${now.arguments}`;
    else { item.state = 'done'; item.say = '已装过，不改'; }
  } else if (ctx.record.get(item.key)) item.say = '装过之后被删掉了，不重新装。要重装先运行 undo --apply';
  else if (!paseoReady(ctx.config.scheduler.paseoRoot).every(Boolean)) item.say = '底座还没装好并自检，弄好后再运行一次向导才装';
  else {
    item.state = 'add';
    item.say = `登记计划任务 ${module.TASK}，登录时启动后台调度。撤销：删掉这个计划任务`;
    item.apply = async () => { await module.install(); return { kind: 'autostart', key: item.key, arguments: wanted.arguments }; };
  }
  return [item];
}

export async function autostartUndo(record, ctx) {
  if (ctx.redirected && !ctx.autostart) throw new Error('用户目录是临时指定的，不碰计划任务');
  const module = await autostartModule(ctx), now = await module.status();
  if (!now) return '登录自启本来就没有了';
  if (now.description !== module.MARK || now.arguments !== record.arguments) return '登录自启的计划任务后来改过，留着没动';
  if (ctx.dry) return '会去掉登录自启';
  await module.uninstall();
  return '去掉了登录自启（正在跑的后台不受影响）';
}
