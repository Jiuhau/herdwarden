// 派活权限按时间自动换档（总登记账号的 schedule 字段）。只算时间和生成说明，读写在 agents-registry.mjs。
//   { rules: [{ days?: [1-7], from?: 'HH:MM', to?: 'HH:MM', start?: 'YYYY-MM-DD HH:MM', end?: 同上, mode }], otherwise: mode, text }
// 都按北京时间。规则从上往下，第一条对上的算数；from 晚于 to 就是跨夜，days 按开始那天算。
export const MODES = ['auto', 'named', 'off'];
export const SCHEDULE_HELP = `时间规则的写法（都是北京时间，从上往下第一条对上的算数）：
  {"rules":[{"days":[1,2,3,4,5],"from":"09:00","to":"18:00","mode":"off"}],"otherwise":"auto"}
  mode / otherwise：auto 自动、named 点名才用、off 停用
  days：1-7 是周一到周日，不写就是每天
  from / to：时段，成对写，不写就是全天；22:00 到 08:00 这样会跨夜，算开始那天的；到半夜写 24:00
  start / end：只在一段日子里有效，如 "end":"2026-12-25 00:00"，到这个时刻就失效；可只写一个，长期有效就都不写`;
const NAME = { auto: '自动', named: '点名才用', off: '停用' };
const WEEK = ['', '一', '二', '三', '四', '五', '六', '日'];
const MINUTE = 60_000, DAY = 86_400_000, BEIJING = 8 * 60 * MINUTE;
const FIELDS = ['days', 'from', 'to', 'start', 'end', 'mode'];
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const clock = (v) => {
  const m = typeof v === 'string' && /^(\d\d):(\d\d)$/.exec(v);
  const n = m ? m[1] * 60 + +m[2] : NaN;
  return m && m[2] < 60 && n <= 1440 ? n : NaN;
};
const moment = (v) => {
  const m = typeof v === 'string' && /^(\d{4}-\d\d-\d\d) (\d\d:\d\d)$/.exec(v);
  if (!m || !(clock(m[2]) < 1440)) return NaN;
  const at = Date.parse(`${m[1]}T${m[2]}:00+08:00`);
  return new Date(at + BEIJING).toISOString().slice(0, 10) === m[1] ? at : NaN; // 2 月 30 日这种不收
};

export function scheduleProblems(value) {
  if (!isObject(value)) return ['时间规则必须是对象'];
  const out = [];
  if (!MODES.includes(value.otherwise)) out.push(`otherwise 只能是 ${MODES.join('/')}`);
  if (!Array.isArray(value.rules) || !value.rules.length || value.rules.length > 20) return [...out, 'rules 要有 1 到 20 条'];
  value.rules.forEach((r, i) => {
    const at = `第 ${i + 1} 条`;
    if (!isObject(r)) return out.push(`${at}必须是对象`);
    const extra = Object.keys(r).filter((k) => !FIELDS.includes(k));
    if (extra.length) out.push(`${at}有不认识的字段：${extra.join('、')}`);
    if (!MODES.includes(r.mode)) out.push(`${at} mode 只能是 ${MODES.join('/')}`);
    if (r.days !== undefined && (!Array.isArray(r.days) || !r.days.length || new Set(r.days).size !== r.days.length || r.days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)))
      out.push(`${at} days 要写 1 到 7，不重复`);
    if (r.from !== undefined || r.to !== undefined) {
      const a = clock(r.from), b = clock(r.to);
      if (!(a < 1440) || !(b > 0 || r.to === '00:00') || a === b) out.push(`${at} from 和 to 要成对写成 HH:MM，且不能相同`);
    }
    for (const k of ['start', 'end']) if (r[k] !== undefined && Number.isNaN(moment(r[k]))) out.push(`${at} ${k} 要写成 YYYY-MM-DD HH:MM`);
    if (moment(r.start) >= moment(r.end)) out.push(`${at} start 要早于 end`);
    if (r.days === undefined && r.from === undefined && r.start === undefined && r.end === undefined) out.push(`${at}没写时间，一直有效的直接用三档开关`);
  });
  return out;
}

function hits(rule, now) {
  if (rule.start !== undefined && now < moment(rule.start)) return false;
  if (rule.end !== undefined && now >= moment(rule.end)) return false;
  const local = new Date(now + BEIJING), minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const today = local.getUTCDay() || 7, yesterday = today === 1 ? 7 : today - 1;
  const on = (day) => !rule.days || rule.days.includes(day);
  if (rule.from === undefined) return on(today);
  const a = clock(rule.from), b = clock(rule.to);
  return a < b ? on(today) && minute >= a && minute < b : (on(today) && minute >= a) || (on(yesterday) && minute < b);
}

// 账号此刻的派活权限：没设时间规则就是登记的那一档。
export const modeAt = (account, now = Date.now()) => !account?.schedule ? account?.dispatch
  : account.schedule.rules.find((r) => hits(r, now))?.mode ?? account.schedule.otherwise;

// 下次换档的时刻，8 天内不换返回 null。
export function nextChange(account, now = Date.now()) {
  if (!account?.schedule) return null;
  const mode = modeAt(account, now), first = Math.floor(now / MINUTE) * MINUTE + MINUTE;
  for (let t = first; t <= now + 8 * DAY; t += MINUTE) if (modeAt(account, t) !== mode) return t;
  return null;
}

function daysText(days) {
  if (!days || days.length === 7) return '每天';
  const d = [...days].sort((a, b) => a - b);
  return d.length > 2 && d.at(-1) - d[0] === d.length - 1 ? `周${WEEK[d[0]]}到周${WEEK[d.at(-1)]}` : d.map((x) => '周' + WEEK[x]).join('、');
}
// 给人看的说明只从规则生成，不让写的人另写一份，免得对不上。
export function scheduleText({ rules, otherwise }) {
  return [...rules.map((r) => {
    const span = r.start && r.end ? `${r.start} 到 ${r.end}` : r.start ? `${r.start} 起` : r.end ? `${r.end} 之前` : '';
    const when = r.days || r.from || !span ? daysText(r.days) : '';
    const hours = r.from ? `${r.from}–${clock(r.to) <= clock(r.from) ? '次日 ' : ''}${r.to}` : '';
    return `${[span, when, hours].filter(Boolean).join(' ')} ${NAME[r.mode]}`;
  }), `其他时间${NAME[otherwise]}`].join('；');
}
