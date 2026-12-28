// 开独立窗口：用户自己接管的窗口，和主窗测试用的临时窗口。别的活走后台任务。
// 能不能派、挑哪个号和后台派活是同一份判断（src/selection.mjs），这里只备齐它要的东西、开窗、留凭据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { HANDOFF_ROOT, identifyWindow, reportedSessionId, sameWindow } from './window-identity.mjs';
import { normalizeWindowName } from './window-naming.mjs';
import { cliWindow, runtimeHerdr, probeWindow, snapshotWindow, createReportStore } from '../hooks/dispatch-reports.mjs';
import { HANDOFF_CATEGORIES } from '../skills/handoff/scripts/handoff-pool.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { lineage } from '../core/consent.mjs';
import { byRouting } from '../../quota/lib/pick.mjs';
import { candidates as boardCandidates, laneSetting, keyOf, lanesOf, matchedLane, readBoard as readDispatchBoard } from '../../src/dispatch-board.mjs';
import { avoided, chooseAccount, createQuotaBook, judgeAccounts, marksOf, modelText, permitsNeeded, quotaLine, quotaOf, suggested, tieBreak } from '../../src/selection.mjs';
import { loadConfig } from '../../src/config.mjs';
import { DIFFICULTIES, DIFFICULTY_HELP, MISFIT_HELP, gradeOf, gradeText, isDifficulty } from '../../src/difficulty.mjs';
import { entries, places, sessionIdsOnDisk } from './lost-session.mjs';
import { claimQuotaConsent, verifyNamedModel, verifyQuotaConsent } from './dispatch-quota-consent.mjs';
import { olderShell, oldShellNote, retiredCall } from './dispatch-retired.mjs';
import { gitBash, publicScript, quotaCommand, quotaData, SETTINGS } from '../lib/settings.mjs';
import { launcherCall } from '../../src/launcher.mjs'; // 不经 settings：开窗进行到一半时换了新版，内存里的 settings 还是旧的
import { agentOf, modelReader, unsupported } from '../../src/agents/index.mjs';
import { SAFE_MODEL } from '../../src/agents/common.mjs';
import { account as accountOf, accounts, accountHome, client as clientInfo, clientOf,
  dispatchClients, effortLevels } from './agents-registry.mjs';

const engine = publicScript('skills/handoff/scripts/dispatch_window.mjs');
const requestId = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$' };
const categoryField = { type: 'string', minLength: 1, maxLength: 60, description: '任务类别，写 lanes 里的名字，或 ' + [...HANDOFF_CATEGORIES].join('、') };
const input = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description, maxLength) => ({ type: 'string', description, minLength: 1, maxLength });
export const launchTools = [
  { name: 'candidates', description: '开独立窗口前先看：各账号能用的模型、思考档位和额度，现在能不能派。普通任务派后台，不用它。', inputSchema: input({ category: categoryField,
    equally_suitable: { type:'array', minItems:2, uniqueItems:true, items:{type:'string',enum:dispatchClients()}, description:'几家同等合适、想按额度挑时填，回里面额度最多的那个号' }
  }) },
  { name: 'dispatch', description: '开一个用户自己接管的独立窗口（independent:true），或主窗测试用的临时窗口。模型和档位由你从 candidates 里选，选的用不了会退回并附名单，不会自动换。只有重试同一次开窗时沿用 request_id 和原参数，已经开出来的会认回来，不会多开。', inputSchema: input({
    request_id: requestId, project: str('目标 Herdr 工作区名', 80), category: categoryField,
    task: str('任务正文、背景与约束', 64000), completion: str('可核验的完成条件', 8000),
    difficulty: { type: 'string', enum: Object.keys(DIFFICULTIES), description: DIFFICULTY_HELP },
    name: str('窗口标题，可省略', 76), cwd: str('可选的绝对工作目录', 1024),
    model: str('必填，照抄所选候选行的 model', 120), effort: str('从同一行的 efforts 里选；efforts 为空的不填或写 none', 20),
    account: str('账号。候选行带 manual_only 的必须写明；其余不写就在同家自动号里挑额度多的', 60),
    independent: { type: 'boolean', description: '固定填 true。没有窗口的后台任务用 agent_control 的 dispatch（默认后台）' },
    temporary: { type:'boolean', description:'只和 independent:true 一起用：主窗为自己测试开的临时窗口，不是给用户接管的。用完本窗直接用 close_window 关，不用用户原话；忘了关，空闲超过 15 分钟由窗口巡查关掉。要给用户用的窗口不要填' },
    user_quote: str('用「点名才用」的号、不派名单里的型号、allow_skip 或 allow_misfit 时填：逐字摘用户在本窗（或本窗接手的前任窗口）亲口说过的一句，说法不限，不用让他重打。是不是这个意思由你判断', 8000),
    allow_skip: { type:'boolean', description:'用户当次点名要用标了 skip 的低额度号时填 true，写明 account 和 model，附 user_quote。只对这一次有效；用完、停用的照样不行' },
    allow_misfit: { type:'boolean', description: MISFIT_HELP },
    company_confirmed: { type:'boolean', description:'用户本次确认过用公司号才填 true' },
    return_to_launcher: { type:'boolean', description:'独立窗口需要把本项结果自动回传发起窗时开启' }
  }, ['request_id', 'project', 'category', 'task', 'completion', 'difficulty', 'model', 'independent']) }
];

const guidance = [
  // 分工约定是各人自己的：window.json 的 guidance 整个换掉前面这句
  ...(SETTINGS.guidance ?? ['候选已按配置里的分工和额度排好。use_first 的额度优先用，标 skip 的默认不派。']),
  '每个窗口单独选模型和档位：查找、整理用轻量模型 low；照现有接口和范例实现用 medium；要自己设计、解决跨组件冲突或定位未知故障才用 high。',
  '在候选里找到要用的那一行，model 原样填进 dispatch，effort 从同一行的 efforts 里选。efforts 为空就不填 effort。带 manual_only 的只在用户点名时选，要同时填 account 和 user_quote。',
].join('\n');
const readLanes = () => { try { return readDispatchBoard().board; } catch { return null; } };
/** 开窗、交接用的类别只有固定那几个：看板上的标签换算成它归的那一类，自己建的都按 general。都对不上就是写错了。 */
export function windowCategory(category, { board = readLanes(), settings = null } = {}) {
  const key = keyOf(category);
  if (HANDOFF_CATEGORIES.has(key)) return key;
  const lane = matchedLane(category, settings, board);
  if (lane) return HANDOFF_CATEGORIES.has(lane) ? lane : 'general';
  throw Error(`未知任务类别「${category}」，能写的有 ${[...lanesOf(board).map(l => l.name), ...HANDOFF_CATEGORIES].join('、')}`);
}
// 先让额度那边采一遍，读数都写进结果文件；怎么判和后台派活一样，都从那个文件看
function refreshQuota() {
  const result = spawnSync(...quotaCommand(['quota', '--json']), {
    encoding: 'utf8', timeout: 35000, windowsHide: true, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' }
  });
  if (result.error || result.status !== 0) throw Error('额度没能现刷，用的是上次的结果');
}
// 型号清单和后台派活同一份读法（适配器的 models），只是要问客户端时直接起它，不进任务外壳
function clientModels(kind, account) {
  const client = clientInfo(kind), item = accountOf(account);
  if (client?.modelSource === 'static') return client.models.map(m => ({ model:m.id, efforts:[...m.efforts] }));
  const read = modelReader(client?.modelSource);
  if (!read) throw Error('不认识的模型来源：' + client?.modelSource);
  const run = args => {
    const { file, args: argv, options } = launcherCall(item.launcher, [...item.args, ...args], { name: kind, bash: gitBash });
    const r = spawnSync(file, argv, { encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, ...item.env }, ...options });
    return { code: r.status ?? 1, out: r.stdout ?? '' };
  };
  return read({ home: accountHome(item), client, python: loadConfig().scheduler.python ?? undefined, run });
}

/**
 * 每个账号现在能不能开窗、有什么模型。额度行、模型和刷新都能换成假的，测试用。
 */
/**
 * 照派活看板全局那一层，把排到的号提到名单前面，再加一句提醒。
 * 独立窗口是用户自己要接管的，这里只排序、只提醒，不拦也不退回。
 * 某个主窗自己的设置不算数：开独立窗口没有主窗。
 */
export function byBoard(options, category, { board = null, settings = null, now = Date.now() } = {}) {
  if (!board) return { options, note: null };
  const { list, scope, emptied, lane, laneName } = boardCandidates({ category, parent: null, options, board, settings, now }), where = `「${laneName}」`;
  if (scope !== 'global') return { options, note: null }; // 这类活没排过，照原来的名单
  if (emptied) return { options, note: `你在看板上把${where}清空了，后台不会自动派这类活；独立窗口是你自己接管的，照样能开。` };
  const steps = laneSetting({ lane, parent: null, board, now }).steps.map(({ ais }) => ais.map((a) => a.account).filter((id) => options.some((o) => o.account === id))).filter((ids) => ids.length);
  if (!steps.length) return { options, note: null };
  // 现在能用的照挑人的先后排，排到了却用不了的跟在后面
  const order = [...new Set([...list.map((x) => x.account), ...steps.flat()])], at = (o) => { const n = order.indexOf(o.account); return n < 0 ? order.length : n; };
  return { options: [...options].sort((a, b) => at(a) - at(b)), prefer: list.map((x) => x.account),
    note: `按中控台「派活」页的看板，${where}先后是 ${steps.map((ids) => ids.join(' 和 ')).join(' → ')}，已排在前面。独立窗口不受看板限制，用别的号也能开。` };
}

export function catalog(category, { now = Date.now(), refresh = refreshQuota, models = clientModels, data, config = loadConfig(), grades = config.scheduler,
  board = readLanes(),
  book = createQuotaBook(path.join(quotaData(), 'quota-latest.json')) } = {}) {
  const kind = windowCategory(category, { board, settings: grades });
  let note = null;
  try { refresh(); } catch (e) { note = e.message; }
  const { accounts: rows, problem } = book(now);
  const judged = judgeAccounts(accounts().filter(a => dispatchClients().includes(a.client)), { now, data, needLine: true, weeklyPerHour: config.quotaRefresh.weeklyPerHour,
    quota: id => quotaOf(rows?.[id], { now, staleMs: config.quotaRefresh.staleMinutes * 60_000, problem }) });
  const options = judged.map(o => {
    if (o.permission === 'off') return { ...o, models: [] };
    // 现在派不了的也读：选了它的型号时才说得出是额度用完还是线路没通
    try { return { ...o, models: models(o.client, o.account).map(m => ({ ...m, ...(avoided(o.client, m.model, config.avoidModels) ? { avoid: true } : {}), grade: gradeOf(o.client, m.model, { tiers: grades.modelTiers, old: grades.challengeModels }) })) }; }
    catch { return { ...o, available: false, blocked: o.blocked ?? '模型清单读不出来', models: [] }; }
  });
  const ranked = byBoard(byRouting(options, kind), category, { board, settings: grades, now });
  return { options: ranked.options, now, note, boardNote: ranked.note, prefer: ranked.prefer, kind, lanes: lanesOf(board).map(({ name, note }) => ({ name, ...(note ? { note } : {}) })) };
}

// 名单和退回时附的清单都用它，照着一次就能填对。窗口这边多说一句旧连接怎么办
const markOf = o => { const marks = marksOf(o); return marks.needs_confirm ? { ...marks, needs_confirm: marks.needs_confirm + '（旧连接没有这个参数，附原话就行）' } : marks; };
/**
 * 定下用哪个号。规则和后台派活一样：型号要写明，选的用不了就退回附名单，不替人换。
 * 窗口派活不单写是哪家：写了账号看账号，没写就看哪家有这个型号。
 */
export function chooseRoute(category, request, available) {
  const { options } = available, has = o => o.models.some(m => m.model === request.model);
  const client = request.account ? clientOf(request.account) : (options.find(o => has(o) && o.permission === 'auto') ?? options.find(has))?.client;
  const list = (rows = suggested(options).filter(o => o.available && o.models.length)) => '。现在能开的：' + (rows
    .map(o => `${o.account}（${[o.models.map(m => modelText(m, '')).join('、'), ...Object.values(markOf(o))].join('；')}）`).join('；') || '没有');
  if (!request.model) throw Error('开窗必须写明模型' + list());
  const old = !request.difficulty && olderShell(request.shell, 2);
  if (!request.difficulty && !old) throw Error(`开窗必须写明难度 difficulty：${DIFFICULTY_HELP}`);
  if (!client) throw Error(`没有哪家现在能用模型 ${request.model}` + list());
  if (!agentOf(client).window?.open) throw Error(unsupported(client, '开独立窗口') + list());
  const fixed = options.filter(o => o.client === client).flatMap(o => o.models).find(m => m.model === request.model)?.fixedEffort;
  let choice;
  const confirmed = request.company_confirmed === true || request.company_claude_confirmed === true;
  // 旧外壳传不过来 company_confirmed：附了用户原话就算确认过，回执里提醒
  const byQuote = !confirmed && olderShell(request.shell, 1) && Boolean(request.user_quote);
  try {
    choice = chooseAccount(options, { client, model: request.model, effort: request.effort, account: request.account, userQuote: request.user_quote,
      difficulty: request.difficulty, allowMisfit: request.allow_misfit === true,
      allowSkip: request.allow_skip === true, chosenBy: request.allow_skip || request.allow_misfit ? 'user' : 'main',
      companyConfirmed: confirmed || byQuote }, { permit: request.skipAuthorization, named: request.named === true, prefer: available.prefer });
    // 写了账号、只差原话或确认的，报错里已经写明补什么；其余附上名单
  } catch (e) {
    if (e.code === 'MISFIT') throw Object.assign(Error(e.message + list(e.options)), { code: e.code });
    throw e.code && !(request.account && ['QUOTA', 'CONFIRM', 'NAMED'].includes(e.code)) ? Error(e.message + list()) : e;
  }
  const notes = [...(byQuote && options.find(o => o.account === choice.account).needsCompanyConfirm ? [oldShellNote('传不了公司号确认，这次按用户原话算确认过')] : []),
    ...(old ? [oldShellNote('没做难度校验')] : []), ...(choice.avoided ? [choice.avoided] : []), ...(choice.misfit ? [choice.misfit] : []), ...(choice.unused ? [choice.unused] : [])];
  return { kind: client, accountId: choice.account, model: choice.model, effort: choice.effort ?? fixed ?? null, fixedEffort: fixed ?? null, how: choice.how,
    ...(notes.length ? { note: notes.join('；') } : {}),
    ...(choice.caution ? { caution: choice.caution } : {}), ...(choice.skipAuthorization ? { skip_authorization: choice.skipAuthorization } : {}) };
}
function sessionFile(dir, match, levels) {
  for (const item of entries(dir)) {
    const target=path.join(dir,item.name);
    if (item.isFile() && match(item.name)) return target;
    if (item.isDirectory() && levels>0) {
      const found=sessionFile(target,match,levels-1);
      if (found) return found;
    }
  }
  return null;
}
function nativeLines(file) {
  if (!file) return [];
  const fd=fs.openSync(file,'r');
  try {
    const size=fs.fstatSync(fd).size, length=Math.min(size,512*1024);
    const offsets=size>length?[0,size-length]:[0];
    return offsets.flatMap(offset=>{
      const data=Buffer.alloc(length);
      const n=fs.readSync(fd,data,0,length,offset);
      return data.subarray(0,n).toString('utf8').split(/\r?\n/).flatMap(line=>{
        if (!line.includes('"model') && !line.includes('"profile.bind"')) return [];
        try { return [JSON.parse(line)]; } catch { return []; }
      });
    });
  } finally { fs.closeSync(fd); }
}
// Native runtime evidence is optional. Never turn an empty cache into proof of
// which model actually ran. Only read metadata for the already-bound session.
// 从哪读写在各家适配器里（window.runtime）。
export function nativeSettings(kind, account, id, {home=os.homedir(),env=process.env}={}) {
  if (!/^[\w-]{1,128}$/.test(id)) return null;
  try {
    return agentOf(kind).window?.runtime?.({ ...places(kind, account, {home,env}), account, sessionId:id, entries, lines:nativeLines, read,
      findFile:(dir,match,levels)=>sessionFile(dir,name=>match(name,id),levels) }) ?? null;
  } catch { return null; }
}

export function previousSessions(kind, account, agents, { home=os.homedir(), env=process.env } = {}) {
  const ids = new Set([...agents.flatMap(a => [a.agent_session?.value, reportedSessionId(a)]).filter(Boolean), ...sessionIdsOnDisk(kind, account, {home,env})]);
  const panes = new Set(agents.map(a => a.pane_id));
  const terminals = new Set(agents.map(a => a.terminal_id));
  return {ids,panes,terminals};
}

export function assertFresh(previous, current, requireSession = false) {
  if (!current?.paneId || !current.terminalId || previous.panes.has(current.paneId) || previous.terminals.has(current.terminalId))
    throw Error('新面板或终端和已有窗口重复，未接手');
  if ((!current.sessionId && requireSession) || (current.sessionId && previous.ids.has(current.sessionId)))
    throw Error('新窗口未取得全新的原生会话，未投递任务');
}

export function candidates({ category = 'general', equally_suitable } = {}, deps) {
  const { options, now, note, boardNote, lanes } = catalog(category, deps);
  const rows = suggested(options), open = rows.filter(o => o.available);
  return { request_id: randomUUID(), category, lanes, guidance, ...(note ? { note } : {}), ...(boardNote ? { board_note: boardNote } : {}),
    candidates: open.flatMap(o => o.models.map(m => ({ client: o.client, account: o.account, ...m, grade: gradeText(m.grade) ?? undefined, ...markOf(o) }))),
    account_quotas: Object.fromEntries(open.map(o => [o.account, { client: o.client, quota: quotaLine(o.quota, now), ...o.hint }])),
    ...(equally_suitable ? { quota_tie_break: tieBreak(options, equally_suitable) } : {}),
    unavailable: rows.filter(o => !o.available).map(o => ({ account: o.account, reason: o.blocked })) };
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')); }
  catch(e) { if (e.code === 'ENOENT') return null; throw e; }
}
function publish(file,value,exclusive = false) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const fd=fs.openSync(tmp,'wx');
    try { fs.writeFileSync(fd,JSON.stringify(value)+'\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (!exclusive) { fs.renameSync(tmp,file); return true; }
    try { fs.linkSync(tmp,file); return true; }
    catch(e) { if(e.code==='EEXIST') return false; throw e; }
  } finally { try { fs.unlinkSync(tmp); } catch(e) { if(e.code!=='ENOENT') throw e; } }
}
function runEngine(args,env) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[engine,...args],{env,windowsHide:true,stdio:['ignore','ignore','pipe']});
    if (env.DISPATCH_MCP_RECEIPT && child.pid) publish(path.join(path.dirname(env.DISPATCH_MCP_RECEIPT),'worker.json'),{pid:child.pid});
    let diagnostic='';
    child.stderr.on('data',b=>{ diagnostic=(diagnostic+b.toString()).slice(-2000); });
    child.once('error',reject);
    // Node 自己的警告（SQLite 的 ExperimentalWarning 之类）不是失败原因
    child.once('close',code=>resolve({code,diagnostic:diagnostic.split(/\r?\n/)
      .filter(s=>s.trim() && !/^\(node:\d+\) \w*Warning:|--trace-warnings/.test(s)).join(' ').slice(0,600)}));
  });
}
function verifiedParent() {
  if (process.env.AGENT_TASK_ID) throw Error('后台任务不能再派活。需要别的 AI 帮忙，写进最后回复交给主窗');
  const herdr=runtimeHerdr(), actor=cliWindow({herdr}), native=identifyWindow({herdr});
  if (!actor?.verified || !actor.canDispatch || !native.canDispatch || !sameWindow(actor,native) || probeWindow(actor,herdr)!=='live')
    throw Error('本窗的 Herdr 身份没核上，没开窗');
  return snapshotWindow(actor);
}
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function workspaceDir(project,cwd,herdr=runtimeHerdr()) {
  const spaces=herdr('workspace','list').result.workspaces;
  const ws=spaces.find(w=>w.label.toLowerCase()===project.toLowerCase());
  if (!ws) {
    const fallback=spaces.find(w=>w.label==='临时') || spaces[0];
    throw Error('未找到目标 Herdr 工作区「'+project+'」。'+(fallback ?
      '可改传 project="'+fallback.label+'"，cwd 填项目绝对路径（如 '+(cwd || path.join(SETTINGS.projects,project))+'）。' :
      '请先在 Herdr 创建该工作区再派发。'));
  }
  let dir=cwd || path.join(SETTINGS.projects,ws.label);
  if (!cwd && !fs.existsSync(dir)) {
    const panes=herdr('pane','list','--workspace',ws.workspace_id).result.panes;
    const pane=panes.find(p=>p.tab_id===ws.active_tab_id) || panes[0];
    dir=pane?.cwd;
  }
  if (!dir || !path.isAbsolute(dir) || !fs.statSync(dir).isDirectory()) throw Error('目标工作目录无效');
  return path.resolve(dir);
}
export function normalizeLaunch(args) {
  const { request_id, project, category, task, completion, cwd=null, name=null, model=null, effort=null, account=null, independent=false }=args;
  if (!new RegExp(requestId.pattern).test(request_id || '')) throw Error('request_id 格式无效');
  if (typeof project!=='string' || project.length>80 || !project.trim() || /[<>:"/\\|?*\x00-\x1f]/.test(project) || /^[.-]|[. ]$/.test(project))
    throw Error('工作区名无效');
  if (typeof category!=='string' || !category.trim() || category.length>60) throw Error('需要任务类别');
  if (typeof task!=='string' || !task.trim() || task.length>64000 || typeof completion!=='string' || !completion.trim() || completion.length>8000)
    throw Error('需要任务正文与完成条件');
  if (model!==null && !SAFE_MODEL.test(model) || effort!==null && effort!=='none' && !effortLevels().includes(effort) || independent!==true)
    throw Error('模型、档位或窗口类型无效');
  if (account!==null && (!SAFE_MODEL.test(account) || !accountOf(account))) throw Error('account 须原样填写候选行里的账号');
  if (args.difficulty!==undefined && !isDifficulty(args.difficulty)) throw Error('难度只能是 '+Object.keys(DIFFICULTIES).join('、'));
  if (account!==null && !model) throw Error('点名账号时也要从该账号的候选行里填 model');
  if (cwd!==null && (typeof cwd!=='string' || !path.isAbsolute(cwd))) throw Error('需要绝对工作目录');
  const defaultName=task.trim().split(/\r?\n/,1)[0].replace(/[<>＜＞\x00-\x1f\x7f]/g,'').replace(/^[#\s-]+/,'').slice(0,22).trim();
  const title = normalizeWindowName(name ?? ((defaultName || '分发任务')+'·'+hash(request_id).slice(0,5)));
  if (!title || title.length>76) throw Error('窗口标题无效');
  for (const key of ['return_to_launcher','temporary','allow_skip','allow_misfit','company_confirmed'])
    if (args[key] !== undefined && typeof args[key] !== 'boolean') throw Error(key + ' 只能是 true 或 false');
  return {request_id,project,category,task,completion,cwd,name:title,model,effort,independent,
    ...(account ? {account} : {}),
    ...(args.difficulty ? {difficulty:args.difficulty} : {}),
    ...(args.allow_skip ? {allow_skip:true} : {}),
    ...(args.allow_misfit ? {allow_misfit:true} : {}),
    ...(typeof args.user_quote === 'string' && args.user_quote.trim() ? {user_quote:args.user_quote} : {}),
    ...(args.return_to_launcher ? {return_to_launcher:true} : {}),
    ...(args.temporary ? {temporary:true} : {}),
    ...(args.company_confirmed || args.company_claude_confirmed ? {company_confirmed:true} : {})};
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid,0); return true; }
  catch(e) { return e.code !== 'ESRCH'; }
}

/** 同一个会话用同一个请求编号，只对应一次开窗。终端号不算在内：Herdr 重启后它会变。 */
const requestKey = (owner, id) => hash([owner.client, owner.sessionId, id]);
/**
 * 这次请求已经占过的记录目录。owners 是本窗和它正式接手的前任：主窗交接换了会话，请求还是那一个。
 * 以前的目录名把终端号也算进去了，按内容认回来。
 */
function claimedFolder(requests, owners, id) {
  const [own, ...before] = owners.map(owner => path.join(requests, requestKey(owner, id)));
  for (const folder of [own, ...before]) if (fs.existsSync(path.join(folder, 'request.json'))) return folder;
  for (const item of entries(requests)) {
    if (!item.isDirectory() || !/^[a-f0-9]{64}$/.test(item.name)) continue;
    const folder = path.join(requests, item.name);
    let old;
    try { old = read(path.join(folder, 'request.json')); } catch { continue; } // 坏了一条不挡别的请求
    if (old?.request_id === id && owners.some(owner => old.owner?.client === owner.client && old.owner.sessionId === owner.sessionId)) return folder;
  }
  return own;
}
// 窗口开好了、凭据没来得及写：启动记录里的身份都对得上，就按它补
function receiptFrom(journal, task, owner) {
  if (journal?.stage !== 'task-confirmed' || !journal.independent || !samePath(journal.task, task) || !sameWindow(journal.parent, owner) ||
      !journal.child?.sessionId || journal.child.paneId !== journal.pane) return null;
  return { status: 'independent', owner, task, name: journal.name, pane: journal.pane, session_id: journal.child.sessionId, account: journal.account, model: journal.model,
    effort: journal.effort, runtime: journal.observed || null, skip_authorization: journal.skipAuthorization || null, dispatchedAt: journal.dispatchedAt,
    independent: true, ...(journal.temporary ? { temporary: true } : {}) };
}
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export async function launch(inputArgs, deps = {}) {
  const retired = retiredCall('dispatch', inputArgs);
  const owner = (deps.owner || verifiedParent)();
  if (retired) throw Error(retired);
  const root = deps.root || HANDOFF_ROOT, now = deps.now || Date.now;
  const args = normalizeLaunch(inputArgs), digest = hash(args);
  const requests = path.join(root, '.dispatch-requests');
  const owners = lineage(owner, deps.links || createHandoffLinks());
  const folder = claimedFolder(requests, owners, args.request_id), key = path.basename(folder);
  const requestFile = path.join(folder, 'request.json'), receiptFile = path.join(folder, 'receipt.json');
  let saved = read(requestFile), replayed = Boolean(saved);
  if (!saved) {
    // 先把会退回的都查完再占请求编号：退回后改好参数，同一个编号还能用
    const available = (deps.catalog || catalog)(args.category, deps.catalogOptions), kind = available.kind ?? args.category;
    // 写了不派的型号：附了原话的核一遍是不是用户点名，没附的由 chooseRoute 退回
    const named = Boolean(args.user_quote) && available.options.some(o => o.models.some(m => m.model === args.model && m.avoid)) && await verifyNamedModel(owner, args, deps.user);
    const need = permitsNeeded(permit => chooseRoute(args.category, { ...args, named, skipAuthorization: permit, shell: deps.shell }, available),
      { model: args.model, effort: args.effort, allowSkip: args.allow_skip, allowMisfit: args.allow_misfit });
    const skipAuthorization = await verifyQuotaConsent(owner, { ...args, allow_skip: need.skip, allow_misfit: need.misfit }, deps.user);
    const { note, ...route } = chooseRoute(args.category, { ...args, named, skipAuthorization, shell: deps.shell }, available);
    const cwd = (deps.workspace || workspaceDir)(args.project, args.cwd);
    if (skipAuthorization && !claimQuotaConsent(skipAuthorization, key, args.request_id, root))
      throw Error('用户那句话已经给另一次派活用过了，这次没开窗。要用低额度的号，请他再说一句');
    const slug = args.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').slice(0, 32);
    const dir = path.join(root, args.project, new Date().toLocaleDateString('sv-SE') + '-' + slug + '-' + key.slice(0, 12)), task = path.join(dir, '任务.md');
    replayed = !publish(requestFile, { owner, task, request_id: args.request_id, digest, reserved_at: now(), pid: process.pid, input: args, cwd, skipAuthorization, ...(note ? { note } : {}) }, true);
    if (!replayed) {
      const cmd = ['--project', args.project, '--name', args.name, '--category', kind, '--cwd', cwd, '--task', task, '--independent', ...(args.temporary ? ['--temporary'] : [])];
      try {
        fs.mkdirSync(dir, { recursive: true });
        const returnStep = args.return_to_launcher ? '\n## 回传本项结果\n\n完成本次任务后，调用 agent_control 的 report（旧连接用 herdr_dispatch 的 report），用一个稳定请求编号提交摘要、实际验收结果和 done，再在本窗回复用户。此回报会送到原发起窗。\n' : '';
        fs.writeFileSync(task, '# ' + args.name + '\n\n' + args.task + '\n\n## 完成条件\n\n' + args.completion + '\n' + returnStep, { flag: 'wx' });
        const result = await (deps.run || runEngine)(cmd, { ...process.env, DISPATCH_MCP_RECEIPT: receiptFile, DISPATCH_MCP_CHOICE: JSON.stringify({ route }) });
        if (result.code !== 0) publish(path.join(folder, 'failure.json'), { error: (result.diagnostic || '开窗的进程没能做完').slice(0, 600) });
      } catch (e) { publish(path.join(folder, 'failure.json'), { error: e.message }); }
    }
    saved = read(requestFile);
  }
  // 下面核凭据、登记回传都按当初占下请求的那个窗口：窗口是它开的，回报顺着继任关系送到本窗
  const claimant = owners.find(w => sameWindow(w, saved?.owner)) && saved.owner;
  if (!claimant || saved.digest !== digest) throw Error('request_id 已绑定其他任务参数');
  const base = { request_id: args.request_id, task: saved.task, replayed, ...(saved.note ? { note: saved.note } : {}) };
  const failure = read(path.join(folder, 'failure.json')), worker = read(path.join(folder, 'worker.json'));
  const orphaned = !processAlive(worker?.pid ?? saved.pid) || now() - saved.reserved_at > 600000;
  const journal = read(path.join(path.dirname(saved.task), '启动状态.json'));
  let receipt = read(receiptFile);
  if (!receipt && (failure || orphaned) && (receipt = receiptFrom(journal, saved.task, claimant))) publish(receiptFile, receipt);
  if (!receipt) return { ...base, status: failure || orphaned ? 'needs_review' : 'starting', stage: journal?.stage || 'preparing',
    pane: journal?.pane || null, error: failure?.error || (orphaned ? '开窗的进程已经退出，没能确认开成没有，原窗口和记录都留着' : '') };
  if (!samePath(receipt.task, saved.task) || !sameWindow(claimant, receipt.owner)) return { ...base, status: 'needs_review', error: '启动凭据和任务对不上' };
  if (args.return_to_launcher && receipt.status === 'independent') {
    if (!journal?.independent || journal.stage !== 'task-confirmed' || !sameWindow(journal.parent, claimant) ||
        journal.child?.paneId !== receipt.pane || journal.child?.sessionId !== receipt.session_id || !samePath(journal.task, saved.task))
      throw Error('独立窗口的回传没核上，保留原请求');
    (deps.store || createReportStore()).prepareReturn(saved.task, claimant, journal.child);
    return { ...base, ...receipt, return_to_launcher: true };
  }
  return { ...base, ...receipt };
}
