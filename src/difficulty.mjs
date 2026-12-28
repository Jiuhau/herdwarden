// 活的难度和型号配不配：派活时难度必填，明显不配的拒绝。只拦不替选，选谁仍由主窗定。
// 型号属于哪一档写在管家配置的 scheduler.modelTiers，代码里没有型号名。
export const DIFFICULTIES = { easy: '简单', normal: '普通', hard: '难' };
export const GRADES = { hard: '攻坚', daily: '日常', fast: '快手' };
export const DIFFICULTY_HELP = '活的难度，必填。easy 简单：找东西、摘原文、照计划操作；normal 普通：照现有接口和范例实现、修明确的 bug、写文档、查完要下结论；'
  + 'hard 难：设计方案、并发和跨组件冲突、定位未知故障、复杂逆向。和型号明显不配会退回并附合适的型号';
export const MISFIT_HELP = '用户当次明确指定了型号和档位、难度校验却不让用时填 true，附 user_quote（后台派活再写 chosen_by:user）。只对这一次有效';
/** 上面那条规则给人看的说法，中控台派活页直接显示。改规则时两句一起改。 */
export const MISFIT_PLAIN = '你说过这次就用哪个型号、哪一档，AI 摘你说过的一句话就能放行这一次，不用照固定说法说';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const rank = (effort) => LEVELS.indexOf(effort);
// 每种难度要什么：哪几档型号能用、各从哪个思考档位起；简单的活只有上限
const NEEDS = {
  easy: { grades: ['fast', 'daily'], most: 'medium' },
  normal: { grades: ['daily'], least: { daily: 'medium' } },
  hard: { grades: ['hard', 'daily'], least: { hard: 'medium', daily: 'high' } },
};
/** 起点档，没有下限的返回 null。没分档的、比要求还强的型号档，按日常档的起点算。型号没有起点档这一档时，比它低的最近一档也算够。 */
function floorOf(difficulty, grade, efforts) {
  const { least } = NEEDS[difficulty], start = least && (least[grade?.grade] ?? least.daily);
  if (!start || efforts.includes(start)) return start ?? null;
  return efforts.filter((e) => rank(e) >= 0 && rank(e) < rank(start)).sort((a, b) => rank(b) - rank(a))[0] ?? start;
}
export const isDifficulty = (value) => Object.hasOwn(NEEDS, value ?? '');
/** a 比 b 难。 */
export const harder = (a, b) => { const order = Object.keys(NEEDS); return order.indexOf(a) > order.indexOf(b); };

/**
 * 型号属于哪一档：{ grade, listed }。配置里没列到的按日常算，listed 是 false。整个没配置返回 null，只按思考档位判。
 * tiers：{ 客户端: { hard, daily, fast } }，值是匹配型号的正则。old：旧键 challengeModels（只分得出攻坚），没写新键时用。
 */
export function gradeOf(client, model, { tiers, old } = {}) {
  const rules = Object.keys(tiers ?? {}).length ? tiers : Object.fromEntries(Object.entries(old ?? {}).map(([c, rule]) => [c, { hard: rule.pattern }]));
  if (!Object.keys(rules).length) return null;
  const grade = Object.keys(GRADES).find((g) => rules[client]?.[g] && new RegExp(rules[client][g], 'i').test(model));
  return grade ? { grade, listed: true } : { grade: 'daily', listed: false };
}
export const gradeText = (g) => !g ? null : g.listed ? GRADES[g.grade] : '没定档';

/** 不配的原因，配就返回 null。efforts 是这个型号有的档位；它根本没有要求的那一档时，只按型号档判。 */
export function misfit(difficulty, { grade, efforts = [], effort }) {
  const need = NEEDS[difficulty], floor = floorOf(difficulty, grade, efforts);
  if (grade && !need.grades.includes(grade.grade)) return `这个型号是${GRADES[grade.grade]}档，「${DIFFICULTIES[difficulty]}」的活只用${need.grades.map((g) => GRADES[g]).join('或')}档`;
  const allowed = (e) => rank(e) >= (floor ? rank(floor) : 0) && rank(e) <= (need.most ? rank(need.most) : LEVELS.length);
  if (rank(effort) < 0 || !efforts.some(allowed) || allowed(effort)) return null;
  return `「${DIFFICULTIES[difficulty]}」的活${grade ? `用${GRADES[grade.grade]}档型号，` : ''}档位要${floor ? ` ${floor} 以上` : `不高于 ${need.most}`}，选的是 ${effort}`;
}
/** 只看够不够，强过头的不算：型号档比要的低、或档位没到起点档的原因，够就返回 null。并活用。 */
export function tooWeak(difficulty, { grade, efforts = [], effort }) {
  const order = Object.keys(GRADES).reverse(), { grades } = NEEDS[difficulty], lowest = order.find((g) => grades.includes(g));
  if (grade && order.indexOf(grade.grade) < order.indexOf(lowest)) return `它的型号是${GRADES[grade.grade]}档，至少要${GRADES[lowest]}档`;
  const floor = floorOf(difficulty, grade, efforts);
  return floor && rank(effort) >= 0 && rank(effort) < rank(floor) ? `它的档位是 ${effort}，要 ${floor} 以上` : null;
}
/** 这个型号里配得上的档位；不分档位的返回空数组，整个型号都不配返回 null。 */
export function fittingEfforts(difficulty, { grade, efforts = [] }) {
  if (!efforts.length) return misfit(difficulty, { grade }) ? null : [];
  const fits = efforts.filter((effort) => !misfit(difficulty, { grade, efforts, effort }));
  return fits.length ? fits : null;
}
