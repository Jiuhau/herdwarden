// Paseo 的配置全部由总登记生成，再按同一份规则检查。检查不过就不启动。
import fs from 'node:fs';
import path from 'node:path';
import { registry as reg } from './shared.mjs';
import { adapters, BUILTIN } from './adapters.mjs';
import { launchCommand } from './accounts.mjs';
import { NATIVE, PYTHON } from './host.mjs';
import { forbidden } from '../install-paseo.mjs';

export { BUILTIN };

export function buildConfig(settings, accounts, data) {
  const providers = Object.fromEntries(BUILTIN.map((id) => [id, { enabled: false }]));
  for (const item of accounts) {
    const a = adapters[item.client];
    const client = data.clients.find((c) => c.id === item.client), homeKey = client.capabilities.homeEnv;
    providers[item.id] = {
      extends: a.base, label: item.label,
      command: [PYTHON, '-I', '-B', path.join(NATIVE, 'agentjob.py'), settings.instance, settings.data, item.id, '--', ...launchCommand(item), ...item.args, ...a.args],
      env: { ...item.env, ...(homeKey ? { [homeKey]: path.normalize(reg.accountHome(item, { registry: data })) } : {}), ...(a.accountEnv ? { [a.accountEnv]: item.id } : {}) },
      // 登记里写明模型的直接给它，省得它另开一个 AI 进程去列
      ...(client.modelSource === 'static' ? { models: client.models.map((m, i) => ({ id: m.id, label: m.id, ...(i === 0 ? { isDefault: true } : {}) })) } : {}),
      // ACP 默认让底座代跑终端命令，起出来的进程和 AI 平级：不降优先级、PATH 是底座那份、不在任务的 Job 里，
      // 停任务也收不掉。声明不代跑，客户端就自己在任务外壳里起。新接的 ACP 客户端自动带上，auditConfig 兜底。
      ...(a.base === 'acp' ? { options: { clientCapabilities: { terminal: false } } } : {}),
    };
  }
  return {
    version: 1,
    daemon: {
      listen: `127.0.0.1:${settings.paseoPort}`, hostnames: ['127.0.0.1', 'localhost'], cors: { allowedOrigins: [] },
      relay: { enabled: false }, usage: { enabled: false },
      // 不给子任务 Paseo 自己的派活工具，免得绕过记账
      tools: { enabled: false, groups: { orchestration: false, schedules: false, changeRequests: false, browser: false } },
      enableTerminalAgentHooks: false, autoArchiveAfterMerge: false,
    },
    pluginsEnabled: false,
    agents: { providers, resumeOnStartup: false },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: false } },
    log: { file: { level: 'info' } },
  };
}

// 返回问题清单，空的才算过。known 是允许出现的账号。
// leftover：审的是上次留下的配置，不是这次新生成的。启动时它整份重写，所以只看「有没有被人改开」，
// 不看「有没有写全」。**以后往这里加检查项，先问一句：旧版本写的配置里没有这一项，会不会被判成不过？**
// 会的话，照下面这条的样子在 leftover 时放过「没写」，只拦明确写错的；不然任何从旧版升上来的机器都起不来。
export function auditConfig(cfg, known, { leftover = false } = {}) {
  const bad = [], off = (v, name) => { if (v !== false) bad.push(`${name} 被打开`); };
  off(cfg.daemon?.usage?.enabled, '自带额度查询');
  off(cfg.pluginsEnabled, '插件');
  off(cfg.daemon?.relay?.enabled, '远程中继');
  off(cfg.agents?.resumeOnStartup, '开机自动续跑');
  off(cfg.daemon?.tools?.enabled, '自带派活工具');
  off(cfg.daemon?.enableTerminalAgentHooks, '终端钩子');
  off(cfg.features?.webUi?.enabled, '网页界面');
  if (!/^127\.0\.0\.1:\d+$/.test(cfg.daemon?.listen ?? '')) bad.push('监听地址不是本机：' + cfg.daemon?.listen);
  const providers = cfg.agents?.providers ?? {};
  for (const id of BUILTIN) if (providers[id]?.enabled !== false) bad.push(`内置 ${id} 没有禁用`);
  for (const [id, p] of Object.entries(providers)) {
    if (BUILTIN.includes(id)) continue;
    if (!known.includes(id)) { if (p.enabled !== false) bad.push(`出现登记以外的账号：${id}`); }
    else if (!p.command?.some((x) => /agentjob\.py$/.test(x))) bad.push(`${id} 没有经过任务外壳启动`);
    else if (Object.values(adapters).some((a) => a.accountEnv && a.accountEnv in (p.env ?? {}) && p.env[a.accountEnv] !== id)) bad.push(`${id} 指定的启动账号对不上`);
    // 旧版本不写这一项，留存配置里没写不算问题（启动时会写上）；明确写成 true 才是被人改开
    else if (p.extends === 'acp' && (leftover ? p.options?.clientCapabilities?.terminal === true : p.options?.clientCapabilities?.terminal !== false)) bad.push(`${id} 没有关掉底座代跑终端`);
  }
  return bad;
}

const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// 启动前：版本、该去掉的是否还在、有没有过假程序检查、上次留下的配置有没有被人改开
export function checkInstall(settings) {
  const bad = [];
  const version = read(path.join(settings.paseoDir, 'node_modules/@getpaseo/server/package.json'))?.version;
  if (version !== settings.paseoVersion) bad.push(`Paseo 版本是 ${version ?? '没装'}，要求 ${settings.paseoVersion}`);
  else {
    for (const p of forbidden(settings.paseoDir)) bad.push('安装目录里有应去掉的东西：' + path.relative(settings.paseoDir, p));
    if (settings.requireVerified && read(path.join(settings.paseoDir, 'verified.json'))?.version !== version) bad.push('这个版本还没过假程序检查，先跑 node scheduler/check-paseo.mjs');
  }
  return bad;
}
export function checkLeftover(settings, accounts) {
  const file = path.join(settings.paseoHome, 'config.json');
  if (!fs.existsSync(file)) return [];
  const cfg = read(file);
  if (!cfg) return ['上次的 Paseo 配置读不懂'];
  const generated = read(path.join(settings.data, 'generated.json'))?.accounts ?? [];
  return auditConfig(cfg, [...new Set([...accounts.map((a) => a.id), ...generated])], { leftover: true });
}
export function writeConfig(settings, cfg, accounts) {
  fs.mkdirSync(settings.paseoHome, { recursive: true });
  const put = (file, v) => { fs.writeFileSync(file + '.tmp', JSON.stringify(v, null, 2)); fs.renameSync(file + '.tmp', file); };
  put(path.join(settings.paseoHome, 'config.json'), cfg);
  put(path.join(settings.data, 'generated.json'), { accounts: accounts.map((a) => a.id), at: new Date().toISOString() });
}
