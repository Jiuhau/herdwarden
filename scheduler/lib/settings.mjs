// 参数只在这里定；本机的路径、线路和分工从管家配置（src/config.mjs）取。测试用 AGENT_SCHED_SETTINGS 指向一份 JSON 覆盖。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../../src/config.mjs';
import { PASEO_VERSION } from '../install-paseo.mjs';
import { waitLines } from './line.mjs';
import { sharedScript } from './shared-scripts.mjs';

export function loadSettings(override = {}) {
  const file = process.env.AGENT_SCHED_SETTINGS, config = loadConfig(), own = config.scheduler;
  const s = {
    data: own.data,
    paseoRoot: own.paseoRoot,
    paseoVersion: PASEO_VERSION,
    registry: path.normalize(config.registry.file),
    quota: path.join(config.paths.quota, 'quota-latest.json'),
    board: path.join(config.home, 'board.json'), // 派活看板，只有中控台页面写得了；没有这份文件就照原来的分工派
    paseoPort: own.paseoPort,
    apiPort: own.apiPort,
    agents: own.agents,
    launchers: own.launchers,
    guide: own.guide,
    deviceServer: own.deviceServer, // null 是没装，不管
    minFreeMemoryMB: own.minFreeMemoryMB, // 可用物理内存低于此值（MB）时新任务先等，0 表示关闭
    memoryCheckMs: 10_000,   // 等内存时多久自己醒来重查一次
    // 推荐顺序；型号属于哪一档，按客户端匹配型号正则，见 src/difficulty.mjs
    categoryClients: own.categoryClients,
    categoryClientNote: own.categoryClientNote,
    modelTiers: own.modelTiers,
    challengeModels: own.challengeModels, // 旧键
    avoidModels: config.avoidModels,      // 不派的型号
    // 续接、续跑、换号、巡查的开关和默认值在 switches.mjs
    quietMinutes: 15,        // 多久没动静标提醒
    releaseMinutes: 5,       // 做完多久后收掉进程，会话还在，随时能续
    // 子代理多久没动静算卡死。取 30 分钟：15 分钟已经提醒过主窗；单条前台命令最长 10 分钟，留三倍，长测试不会被误停
    subagentStallMs: 1_800_000,
    // 子代理都交回后，多久没见 AI 接着干算它不接了。Claude、agy 几秒内就会接，3 分钟够线路慢的时候
    subagentGraceMs: 180_000,
    // 一轮连着核不准（会话查不到、空闲却没有回复、建会话没下文）、又一点动静都没有，满这么久才收尾；有动静就从最后一次重新算。
    // 会话记录读不出来、说不准话送没送到的，也最多核这么久
    // 15 分钟：单条前台命令最长 10 分钟，跑长命令时可以一直没动静，不能误停
    verifyTimeoutMs: 900_000,
    // 插话没收到回执，从报错那一刻起核对多久再下结论。并进别的任务的不看这个，等目标那一轮结束才定
    deliveryTimeoutMs: 120_000,
    cleanupRetryMs: 30_000,  // 要收尾、进程却清不掉时，隔多久再清一次
    reloadDrainDelayMs: 300_000, // 账号配置变动需自动换底座时，被其他在跑任务连续占满超过这么久就先排空新任务，避免无限期饥饿
    contextHookGraceMs: 60_000, // 公共钩子还装着时，到线后先等它提醒这么久
    patrolScript: path.join(import.meta.dirname, '..', '..', 'window', 'patrol.mjs'),
    patrolTimeoutMs: 90_000, // 一次巡查超过这么久就连它起的进程一起结束
    quotaStaleMinutes: config.quotaRefresh.staleMinutes, // 额度读数多久算旧
    quotaWeeklyPerHour: config.quotaRefresh.weeklyPerHour, // 周额度一小时大约用掉百分之几
    // 要等就绪的专线，由配置的 lines 登记：走它的账号在线路没就绪时排队等，不算启动失败
    lines: waitLines(config.lines),
    linePort: undefined,      // 只给测试用：换掉就绪检查的端口，null 是不管线路
    lineCheckMs: 10_000,      // 等线路时多久查一次
    lineStableCount: 4,       // 连续几次就绪才算稳，线路自己登记了 stable 的按登记
    lineAlertMs: 900_000,     // 等了这么久告诉主窗一次
    lineRetryMs: [0, 60_000, 120_000, 300_000], // 查着就绪却还是被启动器拦时，第几次隔多久再试
    scanBlocksMs: 3_600_000, // 多久找一次普通窗口里被官方拦下的，0 是不找
    autostartDelaysMs: [0, 30_000, 120_000, 300_000, 600_000], // 登录后启动，失败隔多久再试
    autoRestart: true,       // 意外退出后自动拉起，命令 auto-restart on|off 可改
    restartDelaysMs: [1_000, 5_000, 15_000, 60_000, 180_000], // 连续失败时每次多等一会儿，用完就停下报警
    restartStableMs: 600_000,  // 稳定跑满这么久，连续失败重新计数
    restartMaxPerDay: 20,
    notifyModule: sharedScript('bin/notify-window.mjs'), // 叫主窗的公共脚本，null 就只留收件箱
    notifyDelayMs: 1_500,    // 几乎同时到的消息并成一次
    notifyRetryMs: [60_000, 180_000, 600_000, 1_800_000, 3_600_000], // 没叫醒主窗时，隔多久再试
    notifyKeepMs: 3 * 86_400_000, // 超过三天没人收就不再叫，消息还在收件箱
    requireVerified: true,   // 没过假程序检查的版本不启动
    ...(file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}),
    ...override,
  };
  if (s.linePort === null) s.lines = [];
  else if (s.linePort) s.lines = s.lines.map((line) => ({ ...line, port: s.linePort }));
  // 巡查看的是本机真正开着的窗口，只有正式的数据目录才定时跑；测试和检查换了目录就不跑，除非自己写明间隔
  s.patrolMs ??= !file && path.resolve(s.data) === path.resolve(own.data) ? 60_000 : 0;
  s.paseoDir = path.join(s.paseoRoot, s.paseoVersion);
  s.paseoHome = path.join(s.data, 'paseo');
  s.db = path.join(s.data, 'scheduler.sqlite');
  s.tokenFile = path.join(s.data, 'api-token');
  s.instance = createHash('sha256').update(path.resolve(s.data).toLowerCase()).digest('hex').slice(0, 12);
  return s;
}
