// 插件从哪取东西。位置和线路一律来自管家自己的配置；插件多出来的几项单独放在管家数据目录的 console.json，
// 测试用 HERDWARDEN_CONSOLE_SETTINGS 指向一份 JSON 逐项覆盖，和调度的 AGENT_SCHED_SETTINGS 一个用法。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 插件自己的根目录：装好后是 <管家安装目录>/console-plugin，和仓库里一样。 */
export const ROOT = path.resolve(import.meta.dirname, '..');
export const DEFAULT_PORT = 6840;
/** console.json 里认的项。liveWindows、manager、stateDir、windowMap、herdr 主要给测试用。体检按这份查写错的。 */
export const KEYS = ['port', 'rules', 'rulesSection', 'confirmNote', 'skillSections', 'workDir', 'repo', 'searchPath', 'quotaCli', 'consoleData',
  'stateDir', 'windowMap', 'liveWindows', 'herdr', 'manager'];

export const readJson = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
};

/** 接口和管家装在一起，管家就在上一层。manager.json 是旧版单独装的插件记的位置。 */
export function managerDir(env = process.env, root = ROOT) {
  const override = env.HERDWARDEN_CONSOLE_SETTINGS ? readJson(env.HERDWARDEN_CONSOLE_SETTINGS, {}) : {};
  return path.resolve(override.manager || readJson(path.join(root, 'manager.json'), {}).manager || path.join(root, '..'));
}

export const fromManager = (manager, relative) => import(pathToFileURL(path.join(manager, relative)).href);

/** 窗口管理的脚本用管家自带的；管家没有的（不归它管的几个）才去公共目录找。 */
export function sharedFile(agents, manager, name) {
  const own = path.join(manager, 'window', name), other = path.join(agents, name);
  return !fs.existsSync(own) && fs.existsSync(other) ? other : own;
}

const texts = (value, fallback) => (Array.isArray(value) && value.every((x) => typeof x === 'string') ? value : fallback);
const text = (value, fallback) => (typeof value === 'string' && value ? value : fallback);
const expand = (value) => (typeof value === 'string' && /^~(?=$|[\\/])/.test(value) ? path.join(os.homedir(), value.slice(1)) : value);

/** 窗口告知（必须让用户知道的事）。按传进来的环境找记录，测试碰不到正式的；旧版管家没有这一套就当没有。 */
async function windowNotices(env, manager) {
  try { return (await fromManager(manager, 'window/lib/notices.mjs')).noticesFor(env); } catch { return null; }
}

/** 窗口互发流水与待投递摘要（只读）。按传进来的环境找目录，测试碰不到正式的。 */
async function windowTellActivity(env, manager) {
  try {
    const mod = await fromManager(manager, 'window/lib/tell-history.mjs');
    const root = mod.tellRootFor(env);
    return (options = {}) => mod.readTellActivity({ root, ...options });
  } catch { return null; }
}

export async function loadSettings(env = process.env, root = ROOT) {
  const manager = managerDir(env, root);
  const [{ loadConfig }, { realHerdr }, { dataPaths }, { createStoredQuotaReader }, { createProviderStatusMonitor }, selection, difficulty, dispatchBoard] = await Promise.all([
    fromManager(manager, 'src/config.mjs'), fromManager(manager, 'src/channel.mjs'),
    fromManager(manager, 'quota/lib/state.mjs'), fromManager(manager, 'quota/lib/stored.mjs'),
    fromManager(manager, 'quota/lib/provider-status.mjs'), fromManager(manager, 'src/selection.mjs'),
    fromManager(manager, 'src/difficulty.mjs'), fromManager(manager, 'src/dispatch-board.mjs')
  ]);
  const config = loadConfig(env);
  const readStored = createStoredQuotaReader();
  let quotaConfig = config;
  let quotaPaths = dataPaths(env);
  const override = env.HERDWARDEN_CONSOLE_SETTINGS ? readJson(env.HERDWARDEN_CONSOLE_SETTINGS, {}) : {};
  const own = { ...readJson(path.join(config.home, 'console.json'), {}), ...override };
  // 和调度自己读同一份覆盖，测试绝不碰正式的数据
  const sched = env.AGENT_SCHED_SETTINGS ? readJson(env.AGENT_SCHED_SETTINGS, {}) : {};
  const stateDir = path.resolve(expand(text(own.stateDir, path.join(config.home, 'console'))));
  return {
    manager,
    selection, // 派活页的标注和原因都用管家选号的那一份
    difficulty, // 难度、型号档的叫法和放行规则同样只认管家这一份
    dispatchBoard, // 派活看板怎么读、这类活现在能派给谁，也只认管家这一份
    // 看板文件和 config.json 同级；调度看的是同一份（scheduler/lib/settings.mjs）
    board: path.resolve(expand(text(sched.board, path.join(config.home, 'board.json')))),
    scheduler: config.scheduler, // 类别归道要用 categoryClients
    notices: await windowNotices(env, manager),
    tellActivity: await windowTellActivity(env, manager),
    home: config.home,
    stateDir,
    // 从中控台启动时，令牌位置和端口由插件入口按 plugin.json 给，中控台认的就是那两个
    tokenFile: env.HERDWARDEN_CONSOLE_TOKEN_FILE || path.join(stateDir, 'console-token'),
    port: Number(env.HERDWARDEN_CONSOLE_PORT) || (Number.isInteger(own.port) ? own.port : DEFAULT_PORT),
    // 中控台的数据目录：只用来搬一次旧的接管记录和卡片顺序，平时不看
    consoleData: path.resolve(expand(env.AGENT_CONSOLE_DATA_DIR || text(own.consoleData, path.join(path.dirname(config.home), 'AgentConsole')))),
    agents: config.scheduler.agents,
    registry: config.registry.file,
    quotaCli: path.resolve(expand(text(own.quotaCli, path.join(manager, 'quota', 'ai-pool.mjs')))),
    readStoredQuota: registry => {
      try {
        quotaConfig = loadConfig(env);
        quotaPaths = dataPaths(env);
      } catch { /* Keep showing results while the config is being fixed. */ }
      return readStored(quotaPaths, { registry, refresh: quotaConfig.quotaRefresh });
    },
    quotaWarnings: () => {
      try { return loadConfig(env).warnings; } catch (error) { return [error.message]; }
    },
    providerStatus: config.providerStatus,
    createProviderStatus: ({ onChange } = {}) => {
      let current = config.providerStatus;
      try { current = loadConfig(env).providerStatus; } catch {}
      return createProviderStatusMonitor({
        config: current,
        cacheFile: path.join(stateDir, 'provider-status.json'),
        onChange,
      });
    },
    searchPath: texts(own.searchPath, ['~/.local/bin']).map(expand),
    schedulerData: sched.data || config.scheduler.data,
    apiPort: sched.apiPort || config.scheduler.apiPort,
    schedulerCli: path.join(manager, 'scheduler', 'cli.mjs'),
    schedulerMcp: path.join(manager, 'scheduler', 'mcp.mjs'),
    guide: config.scheduler.guide,
    rules: own.rules ? path.resolve(expand(own.rules)) : null,
    // 「今天要你同意」后面补一句什么时候不用问，没写就不补
    confirmNote: text(own.confirmNote, ''),
    rulesSection: text(own.rulesSection, '跨项目、跨窗口'),
    skillSections: texts(own.skillSections, ['哪些事派出去', '选模型和档位', '派后台任务']),
    // 管家源码仓库在哪，自己改管家的人才用得上
    repo: text(own.repo, null),
    workDir: path.resolve(expand(text(own.workDir, os.homedir()))),
    // null 是测试用：不去读正在开着的窗口
    liveWindows: own.liveWindows !== false,
    windowMap: own.windowMap ? path.resolve(own.windowMap) : null,
    herdr: own.herdr ? () => ({ bin: own.herdr.bin, env: { ...env, ...own.herdr.env }, prefix: own.herdr.prefix || [] }) : () => ({ ...realHerdr(env), prefix: [] }),
  };
}
