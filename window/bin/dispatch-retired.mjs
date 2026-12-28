// 旧子窗派活（主窗开子窗、盯窗、换窗重派）已停用，普通活都走后台任务。
// 开着的旧会话还拿着开窗那会儿的工具清单，会照旧参数来调：这里认出这类调用，回一句人话和现在的做法。
const NOTE = '旧子窗派活已停用，改用后台任务';
const DISPATCH = '调 agent_control 的 options 看名单，再用 dispatch（默认后台）写明难度、AI、模型、档位和理由';
const OLD = {
  recover: '后台任务断了会自己续上，要接着做用 agent_control 的 resume 填任务编号。接管整个窗口用 takeover',
  accept: '后台任务取过结果就行，没做成再用 agent_control 的 outcome 记。独立窗口用 close_window 关',
  stop: '停后台任务用 agent_control 的 stop 填任务编号。关窗口用 close_window',
  close: '关窗口用 close_window 填面板号',
};

// ---- 旧外壳 ----
/**
 * 外壳（scheduler/agent-control.mjs、mcp.mjs、cli.mjs）的版本，每次派活都带上：窗口工具装在 worker 收到的消息里，后台派活写在请求里。窗口工具每次从盘上读，外壳和它缓存的
 * 参数表要重连才换新，新加的参数从旧外壳传不过来。往工具里加了必填项或新的确认，就把它加一，并在下面记一行：
 *   1  独立窗口能传 company_confirmed
 *   2  派活要写难度 difficulty，能传 allow_misfit；后台派活也带上了版本
 * 没带这个数的是更早的外壳。
 */
export const SHELL = 2;
/** 这次调用来自比 since 旧的外壳：since 那一版才有的参数它传不了，缺了不能当成漏填。 */
export const olderShell = (shell, since) => !(shell >= since);
/** 给旧外壳放行了一项时，写进回执的提醒。what：这次怎么放行的。 */
export const oldShellNote = (what) => `本窗的派活工具是旧版，${what}。重连 MCP 后按新规则`;

const START = 'start-independent-once';
/** 替用户对刚开的独立窗口说一声「开始」，是 send 现在唯一的用法。 */
export const isStart = ({ request_id, text, priority = 'normal' } = {}) => request_id === START && text === '开始' && priority === 'normal';

/** 这次调用要的是不是已经停用的旧子窗功能。是就返回给调用方看的话，不是返回 null。 */
export function retiredCall(name, args = {}) {
  const say = (how) => `${NOTE}。${how}。`;
  if (Object.hasOwn(OLD, name)) return say(OLD[name]);
  if (name === 'send' && !isStart(args)) return say('给后台任务补充说明用 agent_control 的 say 填任务编号，给别的窗口说话用 tell');
  if (!['dispatch', 'candidates'].includes(name)) return null;
  if (args.retry_of !== undefined) return say('拒绝后换人重派：' + DISPATCH + '，retry_of 填原任务编号');
  if (args.takeover_of !== undefined) return say('换个 AI 接着做：' + DISPATCH + '，正文写清前面做到哪。接管整个窗口用 takeover');
  if (args.independent === false || (name === 'dispatch' && args.independent === undefined))
    return say(DISPATCH + '。要开用户自己接管的独立窗口，填 independent:true');
  return null;
}

const text = (description) => ({ type: 'string', minLength: 1, description });
const closed = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const TASK = text('旧任务的绝对路径');
/**
 * 给旧外壳用的清单：它按这份校验参数，清单里没有的工具和参数到不了这边，只会报「未知工具」。
 * 所以旧工具名和旧参数都留着，写明已停用。
 */
export function compatTools(tools) {
  const old = `已停用。${NOTE}`;
  const gone = [['recover', { task: TASK, from_pane: text('旧主窗面板') }], ['stop', { task: TASK }], ['close', { task: TASK }],
    ['accept', { task: TASK, report_id: text('旧回报编号') }]].map(([name, properties]) => ({ name, description: `${old}。${OLD[name]}`, inputSchema: closed(properties, ['task']) }));
  const extra = {
    candidates: { independent: { type: 'boolean', description: old }, retry_of: text(old), takeover_of: text(old) },
    dispatch: { retry_of: text(old), takeover_of: text(old), company_claude_confirmed: { type: 'boolean', description: '旧名，改用 company_confirmed' } },
    send: { priority: { type: 'string', enum: ['normal', 'urgent'], description: old } },
    report: { safe_remainder: { type: 'boolean', description: old } },
  };
  return [...tools.map((t) => extra[t.name] ? { ...t, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, ...extra[t.name] },
    required: t.name === 'dispatch' ? ['request_id'] : t.inputSchema.required } } : t), ...gone];
}
