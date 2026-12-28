// 一件事一个文件。list 给窗口关系图完整记录，pending 和 stamp 只看需要用户动手的事。
// 巡查用 all 清理过期记录。读图、读待处理和铃铛都只读。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { HANDOFFS, readSettings } from './settings.mjs';

// event：发生过就完了，过一阵自己撤。其余的跟着事情走，解决了才撤，过期只是兜底。
export const KINDS = {
  'handoff-failed': { title: '交接没成，两个窗口都留着' },
  'handoff-waiting': { title: '续窗一直没接手' },
  'handoff-open': { title: '续窗已接手，旧窗口还没关掉' },
  'handoff-unsure': { title: '交接停住了，认不准窗口里是谁' },
  'handoff-broken': { title: '交接记录坏了，程序没法照看' },
  'handoff-lost': { title: '交接断了', event: true },
  'quota-relay': { title: '额度接力', event: true },
  'quota-wait': { title: '额度接力在等待' },
  startup: { title: '窗口停在启动提示上，等你点' },
  reminder: { title: '上下文快满，提醒一直送不进去' },
  'tell-undelivered': { title: '窗口之间的一句话没送到', event: true },
  'close-kept': { title: '窗口没有关', event: true },
  'close-unverified': { title: '关闭命令发了，没核实到窗口退出', event: true },
  'close-risk': { title: '按你的确认关掉了有风险的窗口', event: true },
};
const EVENT_MS = 3 * 86_400_000, KEEP_MS = 14 * 86_400_000;
const idOf = (key) => createHash('sha256').update(key).digest('hex').slice(0, 24);

// 旧文件没有 action，按当时的固定措辞识别。新记录由发出方明确说明需要做什么。
function actionOf({ kind, action, text }) {
  if (action !== undefined) return action;
  if (kind === 'handoff-failed' && text.includes('先把续窗关掉')) return 'restart';
  if (kind === 'handoff-open') return text.includes('不会再自动关') ? 'close' : null;
  if (kind === 'handoff-lost') {
    if (text.includes('再收到提醒')) return null;
    if (text.includes('接手以后不在了')) return 'lost-next';
    if (text.includes('没等') && text.includes('接手就关了')) return 'lost-old';
  }
  if (kind === 'reminder' && text.includes('送进去') && text.includes('立即送')) return null;
  if (['quota-relay', 'quota-wait', 'tell-undelivered', 'close-risk'].includes(kind)) return null;
  return kind;
}

// 窗口名可能是面板号、目录或会话编号。只把可读的名字带进文案。
export function readableName(value, window, fallback = '这个窗口') {
  const name = String(value ?? '').trim();
  if (!name || name === window?.sessionId || name === window?.paneId ||
      /[\\/\r\n\x00-\x1f。！？!?；;]|\bw\w+:p\w+|\b[\da-f]{8}-[\da-f-]{20,}|[a-z\d]+(?:[-_][a-z\d]+)+|续窗|签收|登记|投递|风险类别/i.test(name)) return fallback;
  return '「' + name.slice(0, 60) + '」';
}

function userCopy(record) {
  const { name, window, details = {} } = record;
  const who = readableName(name, window);
  const old = readableName(details.oldName, null, '原来的窗口');
  const next = readableName(details.nextName, null, '接手的新窗口');
  const label = readableName(details.label, null, '');
  const receiver = label ? label + '的窗口' : '接手的新窗口';
  const issue = (title, text) => ({ title: who + title, text });
  switch (actionOf(record)) {
    case 'startup':
      return issue('需要你处理' + (details.label || '启动提示'), '请切到这个窗口，' +
        (details.prompt || '按提示做出选择') + '。处理完才能继续。');
    case 'handoff-failed':
      return issue('没能交接工作', '请在原来的窗口里说「接着交接」。交接还没完成，工作留在原来的窗口。');
    case 'restart':
      return issue('没能交接工作', '请先关掉接手的新窗口，再到原来的窗口里说「重新交接」。这次交接用的是旧版程序。');
    case 'handoff-waiting':
      return issue('还没接手工作', '请看看接手的新窗口卡在哪一步。要取消交接，就在' + old + '里说「撤回交接」。');
    case 'handoff-unsure':
      return issue('的交接暂停了', '请检查' + (details.uncertain || '两个窗口') + '，恢复原来的对话。程序暂时认不出原来的对话。');
    case 'handoff-broken':
      return issue('的交接记录读不出来', '请确认哪个窗口还在做这件事，再让它检查交接记录。程序读不到记录，无法继续交接。');
    case 'close':
      return issue('还开着', '如果用不着了，请让任意窗口把它关掉。工作已转到另一个窗口，这个窗口不会再自动关。');
    case 'lost':
    case 'handoff-lost':
      return issue('的交接中断了', '请在还能用的窗口里说「接着做」。交接中断后，工作可能没人继续做。');
    case 'lost-next':
      return issue('的工作可能没人接着做', '请在原来的窗口里说「重新交接」。' + next + '接手后已经关了。');
    case 'lost-old':
      return issue('还没接手，原来的窗口就关了', '请在接手的新窗口里说「接管原来的任务」。原来的窗口在交接完成前就关了。');
    case 'reminder':
      return issue('快记不下更多对话了', '请在这个窗口里说「交接」。程序一直没能把提醒送进去。');
    case 'held':
      return issue('用完了额度，接手情况不明', '请查看' + receiver + '，确认它有没有继续做。程序暂时无法确认新窗口的状态。');
    case 'missing':
      return issue('已关闭，接手情况不明', '请到' + receiver + '里问一下进度。程序没查到谁接手了这件事。');
    case 'sender-gone': {
      const from = readableName(details.fromName, { paneId: details.fromPane }, '发话的窗口');
      return { title: from + '有句话没送到' + who, text: from + '也已经关了。在意的话到' + who + '里问一句。' };
    }
    case 'close-kept': {
      const reason = record.text.includes('没发出去的字') ? '输入框里还有没发出去的字。'
        : record.text.includes('新消息') ? '等待关闭时又收到了新消息。'
        : record.text.includes('后台') ? '窗口还有后台工作。'
        : '程序没能确认现在可以关窗。';
      return issue('没关掉', '请先查看这个窗口，确认可以关了再说一次「关窗」。' + reason);
    }
    case 'close-unverified':
      return issue('是否已关闭还不确定', '请看一下这个窗口还在不在。程序发出了关闭命令，但没能确认结果。');
    default: return null;
  }
}

const under = (handoffs) => path.join(handoffs, '.window-notices');

export function createNotices({ root = under(HANDOFFS), now = Date.now } = {}) {
  const file = (id) => path.join(root, id + '.json');
  const read = (id) => {
    try { const value = JSON.parse(fs.readFileSync(file(id), 'utf8')); return value?.version === 1 && KINDS[value.kind] ? value : null; }
    catch (e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return null; throw e; }
  };
  function write(record) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file(record.id) + '.' + randomUUID() + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { flag: 'wx' }); fs.renameSync(tmp, file(record.id)); }
    finally { fs.rmSync(tmp, { force: true }); }
  }
  const remove = (id) => fs.rmSync(file(id), { force: true });
  /** 全部记录，含用户点过「知道了」的；过期的顺手删掉。 */
  function all(clean = true) {
    let names;
    try { names = fs.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.filter((name) => /^[a-f0-9]{24}\.json$/.test(name)).flatMap((name) => {
      const record = read(name.slice(0, -5));
      if (!record) return [];
      if (now() - record.updatedAt > (KINDS[record.kind].event ? EVENT_MS : KEEP_MS)) { if (clean) remove(record.id); return []; }
      return [record];
    }).sort((a, b) => a.at - b.at);
  }
  const list = () => all(false).filter((record) => !record.dismissedAt).map((record) => {
    const { id, kind, title, text, name, window, at, details } = record;
    const user = userCopy(record);
    return { id, kind, title, text, name, pane: window?.paneId ?? null, session: window?.sessionId ?? null,
      client: window?.client ?? null, at, details, visible: Boolean(user), user };
  });
  const pending = () => list().filter(record => record.visible)
    .map(({ id, kind, pane, session, client, at, user }) => ({ id, kind, pane, session, client, at, ...user }));
  return {
    root, all, list, pending,
    put(key, { kind, text, window = null, name = null, action, details }) {
      if (!KINDS[kind] || !String(text ?? '').trim()) throw Error('通知的类别或内容不对');
      const id = idOf(key), old = read(id), next = { version: 1, id, key, kind, title: KINDS[kind].title, text: String(text), action, details,
        name: name && String(name).slice(0, 160), window: window && { paneId: window.paneId, sessionId: window.sessionId ?? null, client: window.client ?? null } };
      const same = old && Object.keys(next).every(k => JSON.stringify(old[k]) === JSON.stringify(next[k]));
      if (!same) write({ ...next, at: old?.at ?? now(), updatedAt: now(), ...(old?.dismissedAt && { dismissedAt: old.dismissedAt }) });
      return id;
    },
    clear: (key) => remove(idOf(key)),
    dismiss(id) {
      const record = /^[a-f0-9]{24}$/.test(id ?? '') ? read(id) : null;
      if (record && !record.dismissedAt) write({ ...record, dismissedAt: now() });
      return Boolean(record);
    },
    stamp: () => createHash('sha256').update(JSON.stringify(pending())).digest('hex').slice(0, 12),
  };
}

/** 记一条窗口事项。记不上不能影响正在办的事。 */
export function notice(key, value, notices = createNotices()) {
  try { return notices.put(key, value); } catch { return null; }
}
export function clearNotice(key, notices = createNotices()) {
  try { notices.clear(key); } catch { /* 过期会自己清 */ }
}
/** 按传进来的环境找记录。插件、测试用自己的数据目录时走这里，不用自己拼目录。 */
export const noticesFor = (env = process.env, options = {}) => createNotices({ ...options, root: under(readSettings(env).handoffs) });
// 中控台插件用的三个现成入口
export const listNotices = () => createNotices().list();
export const noticeStamp = () => createNotices().stamp();
export const dismissNotice = (id) => createNotices().dismiss(id);
