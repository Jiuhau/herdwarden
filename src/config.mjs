// 管家配置：数据目录里的 config.json。代码只带通用默认值；文件没有就全用默认，内容坏了报错说明。
// 数据目录在哪由安装目录的 local.json 定（见 channel.mjs 的 managerHome），不在这份配置里。
// 以 _ 开头的键当注释，忽略。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALL, managerHome } from './channel.mjs';
import { checkPlaces } from './write-guard.mjs';

export class ConfigError extends Error {}

export const configFile = (env = process.env) => path.join(managerHome(env), 'config.json');

export const DEFAULT_CONTEXT = Object.freeze({ first: 300_000, step: 50_000 });

function defaults(home) {
  return {
    // quota：额度结果、账本和 pool.json 所在目录。环境变量 AI_POOL_DIR 优先
    paths: { quota: path.join(home, 'quota') },
    // staleMinutes：读成功的读数多久算旧，旧了按额度未知挑号。要比采集间隔长
    // weeklyPerHour：干重活时周额度一小时大约用掉百分之几，用来判断重置前用不用得完
    quotaRefresh: { lightMinutes: 5, heavyMinutes: 10, loginMinutes: 60, staleMinutes: 30, weeklyPerHour: 2 },
    // 官方公开状态页轮询：可在 config.json 里关掉、配代理或按客户端覆盖 URL
    providerStatus: { enabled: true, ttlSeconds: 300, timeoutMs: 10_000, proxy: null, sources: {} },
    // file：账号名单。reader：可选，导出 loadRegistry(file) 的现成读取脚本，不写就用自带的
    registry: { file: path.join(home, 'accounts.json'), reader: null },
    // 启动前检查，按账号名单里的线路名登记。direct 之外的线路没登记就不查额度
    lines: {},
    // 分工：从上往下排候选客户端。空的就按账号名单里的顺序
    routing: [],
    // 不派的型号：客户端 → 正则。名单不列，新派活和改派写了就退回，用户点名要用、原话核过的才派
    avoidModels: {},
    // 不再起作用（提示由 selection.mjs 给）。老配置里写着的照收
    prompts: { needsConfirmation: '这个账号此刻不在自动时段。请先获用户本次确认，再传 company_confirmed=true。' },
    // 后台派活，见 scheduler/README.md
    scheduler: {
      data: path.join(home, 'scheduler'), paseoRoot: path.join(home, 'paseo'),
      paseoPort: 6801, apiPort: 6802,
      python: null,      // 不写就用 PATH 里的
      herdr: null,       // 环境里没给 Herdr 程序时用哪个，不写就用 PATH 里的
      npmCache: null,    // 装 Paseo 时的 npm 缓存目录
      // 下面两项按 window.json 的老写法和公共目录在不在补，见 fillShared
      agents: null,      // 公共目录：账号名单、档位表、各家钩子共用的脚本。没有也能用
      launchers: null,   // 各家启动脚本 <客户端>-launcher.ps1 在哪
      guide: null,       // 派活操作指南的路径，写进工具说明和提醒里
      deviceServer: null, // 启动前要先立着的本机服务；不写就不管
      minFreeMemoryMB: 2048, // 可用物理内存低于此值（MB）时排队的新任务先等，0 表示关闭
      categoryClients: { default: [] }, categoryClientNote: null, modelTiers: {}, challengeModels: {},
      contextReminders: DEFAULT_CONTEXT,
      check: { files: [], entries: null },
    },
  };
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const expand = (value) => (/^~(?=$|[\\/])/.test(value) ? path.join(os.homedir(), value.slice(1)) : value);
const keys = (value) => Object.keys(value).filter((k) => !k.startsWith('_'));

// 每个检查函数收 (值, 位置)，返回整理过的值，不对就抛错
const fail = (at, want) => { throw new ConfigError(`${at} ${want}`); };
const text = (v, at) => (typeof v === 'string' && v ? v : fail(at, '要写非空文字'));
const file = (v, at) => {
  const full = expand(text(v, at));
  return path.isAbsolute(full) ? full : fail(at, '要写绝对路径，可以用 ~ 开头');
};
// 程序和目录：能展开成绝对路径的统一成本机写法，交给 cmd 时不会把斜杠当参数
const program = (v, at) => { const full = expand(text(v, at)); return path.isAbsolute(full) ? path.normalize(full) : full; };
const place = (v, at) => path.normalize(file(v, at));
const count = (v, at) => (Number.isInteger(v) && v > 0 ? v : fail(at, '要写正整数'));
const nonNegativeCount = (v, at) => (Number.isInteger(v) && v >= 0 ? v : fail(at, '要写非负整数'));
const positive = (v, at) => (Number.isFinite(v) && v > 0 ? v : fail(at, '要写大于 0 的数'));
const command = (v, at) => expand(text(v, at));
const texts = (v, at) => (Array.isArray(v) ? v.map((x, i) => text(x, `${at}[${i}]`)) : fail(at, '要写文字数组'));
const port = (v, at) => (Number.isInteger(v) && v > 0 && v < 65536 ? v : fail(at, '要写 1 到 65535 的端口号'));
const optionalProxy = (v, at) => {
  if (v === null || v === '') return null;
  const raw = text(v, at);
  try {
    const parsed = new URL(raw);
    if (['http:', 'https:'].includes(parsed.protocol) && parsed.hostname) return parsed.href;
  } catch { /* fall through */ }
  return fail(at, '要写 http:// 或 https:// 开头的代理地址，留空或 null 表示直连');
};
const regex = (v, at) => { try { new RegExp(text(v, at), 'i'); return v; } catch { return fail(at, '要写合法的正则'); } };
const nullable = (check) => (v, at, warnings) => (v === null ? null : check(v, at, warnings));
const map = (check) => (v, at, warnings) => (isObject(v)
  ? Object.fromEntries(keys(v).map((k) => [k, check(v[k], `${at}.${k}`, warnings)])) : fail(at, '要写成对象'));
const pair = (v, at) => (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'string') && v[0] ? v : fail(at, '要写成 [原文, 换成什么]'));
const list = (check) => (v, at, warnings) => (Array.isArray(v) ? v.map((x, i) => check(x, `${at}[${i}]`, warnings)) : fail(at, '要写成数组'));
const shape = (fields, required = []) => (v, at, warnings) => {
  if (!isObject(v)) fail(at, '要写成对象');
  const unknown = keys(v).filter((k) => !Object.hasOwn(fields, k));
  if (unknown.length) warnings(at, unknown.join('、').replace(/\p{Cc}/gu, '�'));
  for (const k of required) if (v[k] === undefined) fail(at, `缺 ${k}`);
  return Object.fromEntries(keys(v).filter((k) => Object.hasOwn(fields, k))
    .map((k) => [k, fields[k](v[k], `${at}.${k}`, warnings)]));
};

const line = shape({
  // 查不到时给人看的原话
  down: text, unknown: text,
  // 这条线路上只许经启动脚本开的客户端（不许直接起 .exe）
  wrapperOnly: texts,
  // 运行一个命令，读输出 JSON 里的一个字段
  status: shape({ command, args: texts, field: text, up: texts, down: texts }, ['command', 'up']),
  // 某个客户端另有查法：经它自己的启动脚本检查，用量接口走本机 CONNECT 隧道
  // wait：这条专线没就绪时后台任务排队等。每次查 tunnel 端口的 /ready，连续 stable 次就绪才算稳；
  // blocked 是启动脚本因它没就绪拦下时的原话（正则），name、hint 是给人看的说法
  clients: map(shape({ entry: file, tunnel: shape({ port }, ['port']), down: text, unknown: text,
    wait: shape({ name: text, blocked: regex, stable: count, hint: text }, ['name', 'blocked']) })),
});

const scheduler = shape({
  data: place, paseoRoot: place, paseoPort: port, apiPort: port,
  python: nullable(place), herdr: nullable(place), npmCache: nullable(place),
  agents: place, launchers: place, guide: nullable(text),
  // 端口没人听就运行 ensure 去拉起
  deviceServer: nullable(shape({ port, ensure: list(program) }, ['port', 'ensure'])),
  // 可用物理内存低于此值（MB）时排队的新任务先等，0 表示关闭
  minFreeMemoryMB: nonNegativeCount,
  contextReminders: (v) => v,
  // 任务类别 → 推荐客户端顺序，default 必有
  categoryClients: (v, at) => { const rules = map(texts)(v, at); return rules.default ? rules : fail(at, '缺 default'); },
  categoryClientNote: nullable(text),
  // 客户端 → 各档型号（正则）：hard 攻坚、daily 日常、fast 快手。没列到的按日常算，整个不写就只按思考档位判
  modelTiers: map(shape({ hard: regex, daily: regex, fast: regex })),
  // 旧键：只分得出攻坚型号，没写 modelTiers 时还认
  challengeModels: map(shape({ pattern: regex, daily: text }, ['pattern', 'daily'])),
  // check-paseo 的线路检查：entries 写明每个启动脚本里哪一行换成假程序，没有要查的写空数组
  check: shape({ files: list(place), entries: nullable(list(shape({ file: place, replace: list(pair) }, ['file', 'replace']))) }),
});

const sections = {
  paths: shape({ quota: file }),
  quotaRefresh: shape({ lightMinutes: count, heavyMinutes: count, loginMinutes: count, staleMinutes: count, weeklyPerHour: positive }),
  providerStatus: shape({
    enabled: (v, at) => (typeof v === 'boolean' ? v : fail(at, '要写 true 或 false')),
    ttlSeconds: count,
    timeoutMs: count,
    proxy: optionalProxy,
    sources: map((v, at, warnings) => (v === false ? false : shape({
      url: text,
      pageUrl: text,
      format: (f, where) => (['statuspage', 'gcp-incidents'].includes(f) ? f : fail(where, '要写 statuspage 或 gcp-incidents')),
      label: text,
      servicePattern: regex,
    })(v, at, warnings))),
  }),
  registry: shape({ file, reader: nullable(file) }),
  // A typo here can make a required route check disappear.
  lines: map((v, at) => line(v, at, (where, unknown) => fail(where, `有不认识的项：${unknown}`))),
  routing: list(shape({ client: text, categories: texts, reason: text }, ['client'])),
  avoidModels: map(regex),
  prompts: shape({ needsConfirmation: text }),
  scheduler,
};

/** window.json 里的公共目录和 Herdr 程序是老写法，config.json 没写时才认。坏了当没有，由窗口管理那边报。 */
function windowValues(home) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, 'window.json'), 'utf8').replace(/^\uFEFF/, '')), at = (value) => {
      const full = typeof value === 'string' ? expand(value) : '';
      return path.isAbsolute(full) ? path.normalize(full) : undefined;
    };
    return { agents: at(data.agents), herdr: at(data.herdr) };
  } catch { return {}; }
}

export const ROSTER = 'agents-registry.json';

/** 公共目录、Herdr 程序只在这里定，别处都读这里的结果。given 是 config.json 里写了的。公共目录只读不写。 */
function fillShared(out, given, home) {
  const s = out.scheduler, old = windowValues(home);
  s.agents ??= old.agents ?? path.join(os.homedir(), '.agents');
  if (given?.scheduler?.herdr === undefined) s.herdr = old.herdr ?? null;
  const bin = path.join(s.agents, 'bin');
  s.launchers ??= fs.existsSync(bin) ? bin : path.join(home, 'launchers');
  out.registryWritten = given?.registry?.file !== undefined;
}

/** 把一份配置内容和默认值合起来。分节的对象按项合并，其余整段替换。 */
export function resolveConfig(data, home) {
  const out = defaults(home);
  const warnings = [];
  let given;
  if (data !== undefined) {
    given = shape(sections)(data, 'config', (at, unknown) => warnings.push(`${at} 已忽略不认识的项：${unknown}`));
    for (const [name, value] of Object.entries(given)) {
      out[name] = ['paths', 'quotaRefresh', 'providerStatus', 'registry', 'prompts', 'scheduler'].includes(name) ? { ...out[name], ...value } : value;
    }
  }
  const reminders = out.scheduler.contextReminders;
  const band = { ...DEFAULT_CONTEXT };
  if (!isObject(reminders)) warnings.push('config.scheduler.contextReminders 要写成对象，已用默认值');
  else for (const key of ['first', 'step']) {
    if (!Object.hasOwn(reminders, key)) continue;
    const value = reminders[key];
    if (Number.isSafeInteger(value) && value > 0) band[key] = value;
    else warnings.push(`config.scheduler.contextReminders.${key} 要写正整数，已用默认值 ${band[key]}`);
  }
  out.scheduler.contextReminders = band;
  fillShared(out, given, home);
  out.scheduler.check = { ...defaults(home).scheduler.check, ...out.scheduler.check };
  for (const [route, { clients = {} }] of Object.entries(out.lines)) {
    for (const [client, item] of Object.entries(clients)) if (item.wait && !item.tunnel) fail(`config.lines.${route}.clients.${client}`, '写了 wait 就要写 tunnel');
  }
  return { ...out, install: path.resolve(INSTALL), home, warnings };
}

let cached = null;
export function loadConfig(env = process.env) {
  const target = configFile(env), home = managerHome(env);
  let stamp = null;
  try { const s = fs.statSync(target); stamp = `${target}|${s.mtimeMs}|${s.size}`; }
  catch (e) { if (e.code !== 'ENOENT') throw new ConfigError(`读不了配置 ${target}（${e.code}）`); }
  const missing = stamp === null;
  // 位置靠这几份在不在、写了什么定，它们变了也要重算
  const window = fs.statSync(path.join(home, 'window.json'), { throwIfNoEntry: false });
  stamp = [stamp ?? target, window?.mtimeMs, window?.size].join('|');
  if (cached?.stamp === stamp) return cached.value;
  let data;
  if (!missing) {
    try { data = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new ConfigError(`配置 ${target} 不是合法的 JSON，改好或删掉它再试`); }
  }
  let value;
  try { value = resolveConfig(data, home); }
  catch (e) { throw e instanceof ConfigError ? new ConfigError(`配置 ${target} 有误：${e.message}`) : e; }
  checkPlaces(home, { 'registry.file': value.registry.file, 'paths.quota': value.paths.quota, 'scheduler.data': value.scheduler.data });
  cached = { stamp, value };
  return value;
}

/**
 * 公共目录、Herdr 程序和账号名单在哪。config.json 写坏了也答得出来（按没写算），给不该因此停下的地方用。
 * registry 是名单该写到哪：配置写的，没写就是数据目录里的 accounts.json。
 * roster 只给读：没写名单位置、自己的又没有时，读公共目录里现成的那份。写绝不能用它。
 */
export function places(env = process.env) {
  let config;
  try { config = loadConfig(env); } catch (e) { if (!(e instanceof ConfigError)) throw e; config = resolveConfig(undefined, managerHome(env)); }
  const { agents, herdr } = config.scheduler, registry = config.registry.file, shared = path.join(agents, ROSTER);
  return { agents, herdr, registry, roster: !config.registryWritten && !fs.existsSync(registry) && fs.existsSync(shared) ? shared : registry };
}
