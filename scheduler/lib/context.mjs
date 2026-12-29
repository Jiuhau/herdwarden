// 上下文快满：从外面读用量、算到没到提醒线、写给后台任务的两段说明。
// 各家的读法在各自适配器里（context），和档位一样搬自公共钩子（context-watch、background-task、agy-hook-support、dispatch-quota-evidence），口径和它们一样。
// 钩子还装着时两边会同时看到到线：读它的记录就知道它提醒过没有；调度提醒前先在那里占住这一档，它就不再说一遍。
// 窗口巡查（window/patrol.mjs）也用这里的读法、档位和记录，只是记录里的提醒策略换成窗口那一个。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentOf } from '../../src/agents/index.mjs';
import { DEFAULT_CONTEXT, loadConfig } from '../../src/config.mjs';

const warned = new WeakSet();
export function reminderSettings(log, env) {
  const config = loadConfig(env);
  if (!warned.has(config)) {
    for (const warning of config.warnings) {
      if (warning.startsWith('config.scheduler.contextReminders')) log(warning);
    }
    warned.add(config);
  }
  return config.scheduler.contextReminders;
}

const POLICY = 'background-v1'; // 钩子记录里「按后台任务提醒的」标记
export const WINDOW_POLICY = 'always-v1'; // 「按 Herdr 里的窗口提醒的」标记，同公共钩子的 REDLINE_POLICY

export const cleanupNotice = '\n交最后结果或写续接之前，先停掉自己起的后台服务和命令；真在等结果的除外。';

export const startNotice = (id) => `\n\n---\n【后台任务 ${id}】你由调度程序在后台运行，没有窗口。不用起窗口名，不登记窗口，不开窗、不通过中控台再次派活，也不用调 agent_control 的 report 回报。按任务难度和当前模型成本自行执行或使用客户端支持且获准的原生子 Agent，简单查询、复现和机械验证优先低成本子 Agent。` +
  '开了子代理，要在同一轮里等它们交回结果再结束；能选前台开的用前台（Claude 填 run_in_background: false，多个写在同一条消息里一起开，照样同时跑）。只剩等待时，不要拿「等结果」当最后一条回复。' +
  '最后一条回复就是交给主窗的结果，写清做了什么、依据和没做到的。要主窗或用户定的，把问题和你的建议写进最后回复，然后结束。规则、安全守卫照常。';

export const redlineNotice = (used, handoff, mark) => `【${used == null ? '额度低于交接阈值' : '上下文 ' + Math.round(used / 10_000) + ' 万'}，到红线了】你是后台任务，不开新窗，不跑 auto_handoff.mjs，也不用告诉用户。` +
  `完成手上这一步后，把目标、已完成、未完成、关键路径、注意事项写进 ${handoff}（UTF-8），最后一行单独写 ${mark}，然后结束这一轮，调度程序会开新会话接着做。` +
  '如果任务已经全部做完，就不写续接，把完整的最终结果再给一遍。';

// 这个账号装没装某个公共钩子：看客户端自己的钩子配置里提没提到它
export function hooked(client, home, script) {
  try { return fs.readFileSync(path.join(home, ...agentOf(client).context.hookConfig), 'utf8').includes(script); } catch { return false; }
}

// ---- 用量 ----
const found = new Map();
// 会话记录里最近一次请求的用量 { used, window, file }；没有记录或读不懂返回 null
export function recordUsage({ client, home, sessionId, registry }) {
  if (!home || !sessionId) return null;
  try {
    let file = found.get(sessionId);
    if (!file || !fs.existsSync(file)) {
      file = agentOf(client).context?.file?.(home, sessionId) ?? registry.sessionFiles(client, home, sessionId)[0];
      if (!file || !fs.existsSync(file)) return null;
      if (found.size > 200) found.clear();
      found.set(sessionId, file);
    }
    const r = agentOf(client).context?.usage(file);
    return r?.used > 0 ? { ...r, file } : null;
  } catch { return null; }
}

/** 会话现在用的型号和档位（部分型号的提醒线按它们提前）。这家不按这个提前、或读不到都返回空对象。 */
export const settingsOf = (client, file) => agentOf(client).context?.settings?.(file) ?? {};

// ---- 提醒线 ----
// first 是第一次提醒的用量，之后每涨 step 再提醒
export function bandOf({ client, model, effort, window }, capabilities = {}, limits = DEFAULT_CONTEXT) {
  const own = agentOf(client).context?.band?.(window);
  if (own) return { ...own, first: Math.min(own.first, limits.first) };
  const early = capabilities.contextReminders?.find((r) => r.model === model?.toLowerCase() && r.efforts.includes(effort));
  return { first: Math.min(early?.first ?? limits.first, limits.first), step: limits.step };
}
export const bucketOf = (used, { first, step }) => used < first ? -1 : Math.floor((used - first) / step);

// ---- 钩子自己的提醒记录 ----
export function hookStateFile({ client, home, sessionId, data, registry }) {
  const own = agentOf(client).context;
  if (own.hookFile) return own.hookFile({ data, registry, sessionId });
  const dirs = own.hookDirs({ home, capabilities: data.clients.find((c) => c.id === client)?.capabilities ?? {} });
  const dir = dirs.find((d) => fs.existsSync(d)) ?? dirs.at(-1);
  return path.join(dir, sessionId + '.json');
}
// 钩子在这个会话里提醒到第几档，没提醒过是 -1。调度占位的不算
export function hookBucket(ctx, band, policy = POLICY) {
  try {
    const st = JSON.parse(fs.readFileSync(hookStateFile(ctx), 'utf8'));
    if (st.by === 'scheduler' || st.by === 'patrol' || st.policy !== policy) return -1;
    return st.bucket ?? bucketOf(st.lastLevel ?? st.level ?? 0, band);
  } catch { return -1; }
}
export function claimHook(ctx, band, { used, window, file, model = null }, { policy = POLICY, by = 'scheduler' } = {}) {
  const bucket = bucketOf(used, band), target = hookStateFile(ctx), level = band.first + bucket * band.step;
  if (bucket < 0) return;
  const at = Date.now();
  const own = agentOf(ctx.client).context.claim({ bucket, used, window, model, file, at, level });
  if (!own) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify({ ...own, policy, by })); fs.renameSync(tmp, target); }
  finally { fs.rmSync(tmp, { force: true }); }
}
