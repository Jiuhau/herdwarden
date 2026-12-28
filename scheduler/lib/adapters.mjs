// 后台派活要的各家差异，写在各自适配器的 background 里（src/agents），这里只汇总。
// base 是底座里用哪种接法。accountEnv：告诉入口用哪个账号。写了它入口就不写目录信任，认不出或对不上直接拒绝，不会落到默认号。
// tiers：插话三档 now 立即 / step 当前步骤后 / restart 停下再续，值是实际会生效的档。
import { agentList } from '../../src/agents/index.mjs';

export const adapters = Object.fromEntries(agentList.filter((a) => a.background).map((a) => [a.id, a.background]));
// Paseo 内置的各家：全局关插件后 antigravity、muse 仍会默认启用，所以逐个点名关
export const BUILTIN = ['claude', 'codex', 'copilot', 'opencode', 'pi', 'omp', 'antigravity', 'muse', 'goose', 'hermes', 'fx', 'hoplite'];
export const TIERS = ['now', 'step', 'restart'];
export const TIER_LABEL = { now: '立即', step: '当前步骤后', restart: '停下再续', turn: '新一轮' };
