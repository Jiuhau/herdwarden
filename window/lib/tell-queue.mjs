// 窗口互发的消息投不进去时先存这儿，等对方输入框空了由巡查投。一条一个文件，放在交接根目录的 .window-tells/。
//
//   createTellQueue()                 存档：add / list / pending / remove
//   deliverTells({ ... })             巡查每一遍跑一次：按先后投，投成或收场就删
//
// 规矩：同一个收件窗口按先后顺序投，前面那条投不进去，后面的接着排；投一条用 notify-window 的 deliver，
// 它自己会顺着交接登记找到续窗、提交前再看一眼输入框、同一条不重复投。收件窗口没了，或者 30 分钟还投不进去，
// 给发话窗口回一句，只有它也不在了才请用户看。正文只存在这些文件里，日志和告知都不带。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { clearNotice, notice, readableName } from './notices.mjs';
import { HANDOFFS } from './settings.mjs';
import { recordTellSent } from './tell-history.mjs';

export const TELL_TIMES = {
  waitMs: 20_000,      // tell 自己先短等这么久，用户多半马上就把草稿发出去了
  pollMs: 2_000,       // 短等期间隔多久看一眼输入框
  giveUpMs: 30 * 60_000, // 排了这么久还投不进去就告诉发话窗口，不再投
};
// 排着的正文能有多长：tell 收 8000 字，加上「【窗口消息·来自 …】」前缀还得投得出去。
// 叫醒主窗那一份默认只收 2000，这里按这个数抬，别处不变。
export const TELL_TEXT_MAX = 9000;
// 投不进去的原因，写给人看的（和 inputBlocker 的分类一一对应）
export const TELL_WHY = {
  draft: '对方输入框里有没发出去的字',
  approval: '对方停在等选择或审批的提示上',
  working: '对方在干活，这家客户端干活时插不进话',
  unsettled: 'Herdr 报的对方窗口状态还没稳定',
  unreadable: '认不准对方的输入框现在能不能收话',
};
export const whyText = (why) => TELL_WHY[why] ?? '投不进去';

const under = (handoffs) => path.join(handoffs, '.window-tells');
const NAME = /^(\d{6})-([a-f0-9]{12})\.json$/;
const seat = (w) => ({ paneId: w.paneId, sessionId: w.sessionId ?? null, client: w.client ?? null });

export function createTellQueue({ root = under(HANDOFFS), now = Date.now } = {}) {
  const names = () => { try { return fs.readdirSync(root).filter((name) => NAME.test(name)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
  const read = (name) => {
    const file = path.join(root, name);
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return value?.version === 1 && value.to?.sessionId && typeof value.text === 'string' ? { ...value, file } : null;
    } catch (e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return null; throw e; }
  };
  const all = () => names().map(read).filter(Boolean).sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : 1));
  // 回话沿用原文件名，顺序以文件里的 seq 为准。
  const nextSeq = () => Math.max(0, ...all().map(item => item.seq)) + 1;
  function replace(item, value) {
    const tmp = item.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(value) + '\n', { flag: 'wx' });
      fs.renameSync(tmp, item.file);
    } finally { fs.rmSync(tmp, { force: true }); }
    return { ...value, file: item.file };
  }
  return {
    root,
    list: all,
    /** 这个收件窗口前面排着的，旧的在前。 */
    pending: (to) => all().filter((item) => item.to.client === to.client && item.to.sessionId === to.sessionId),
    add({ to, toName = null, toWorkspace = null, from, fromName = null, fromWorkspace = null, text, urgent = false, why = null }) {
      fs.mkdirSync(root, { recursive: true });
      let seq = nextSeq();
      for (;;) {
        const id = randomUUID().replaceAll('-', '').slice(0, 12);
        const file = path.join(root, String(seq).padStart(6, '0') + '-' + id + '.json');
        const value = { version: 1, seq, id, at: now(), tries: 0, to: seat(to), toName, ...(toWorkspace ? { toWorkspace } : {}), from: seat(from), fromName, ...(fromWorkspace ? { fromWorkspace } : {}), text, urgent: urgent === true, why };
        try { fs.writeFileSync(file, JSON.stringify(value) + '\n', { flag: 'wx' }); return { ...value, file }; }
        catch (e) { if (e.code !== 'EEXIST') throw e; seq++; }
      }
    },
    // 巡查持锁。原话和回话共用一个文件，进程中断后只能读到替换前或替换后的完整记录。
    reply(item, reason, at) {
      const current = read(path.basename(item.file));
      if (!current || current.reply) return null;
      const name = readableName(item.toName, item.to, '');
      const target = name ? name + '（面板 ' + item.to.paneId + '）' : '面板 ' + item.to.paneId;
      return replace(item, {
        version: 1, seq: nextSeq(), id: item.id, at, tries: 0, reply: true, reason,
        to: item.from, toName: item.fromName, from: item.to, fromName: item.toName,
        text: '你给' + target + '的那句话没送到，原因是' + reason + '，还要紧就重发。',
      });
    },
    /** 投过一次、还没投进去：记下原因和次数，下一遍接着试。 */
    mark(item, why) {
      const { file, ...value } = item;
      return replace(item, { ...value, why, tries: (item.tries ?? 0) + 1, lastAt: now() });
    },
    remove: (item) => fs.rmSync(item.file, { force: true }),
  };
}

/** 窗口名写进告知时的样子。 */
const label = (name, w) => (name && name !== w.paneId ? `「${name}」（面板 ${w.paneId}）` : `面板 ${w.paneId}`);
function recordReply(item, result, notices) {
  const { to, toName, from, fromName, reason } = item;
  const status = { queued: '回话正在排队。', sent: '已回话。', gone: '发话窗口和续窗都不在了。', expired: '回话排满 30 分钟仍没送到。' };
  notice('tell/' + item.id, { kind: 'tell-undelivered', window: from, name: fromName,
    action: result === 'gone' ? 'sender-gone' : null, details: { fromPane: to.paneId, fromName: toName, reason, result },
    text: label(toName, to) + '给' + label(fromName, from) + '的话没送到，原因是' + reason + '。' + status[result] }, notices);
}

/**
 * 这条办完了没有。只认 deliver 给的 delivery，不按提示文字猜：received 核实收到、sending 可能已经送进去了，
 * 这两种都不再投第二遍；claimed（别处正在办、这次没往窗口送）和 blocked 都留着下一遍再试。
 * 没有这个字段的是旧版 deliver，只认它明确说送到了，拿不准就留着。
 */
const reached = (sent) => (sent?.delivery ? ['received', 'sending'].includes(sent.delivery) : sent?.how === 'woke');

/**
 * 巡查跑一遍排着的窗口消息。queue 存档；deliver 往窗口里送话（notify-window 的 deliver）；
 * notices 告知；write 记一条日志（只有类别和编号）；sending 关着时只记录，不真投。
 */
export async function deliverTells({ queue, deliver, notices, now, sending, write }) {
  const items = queue.list();
  if (!items.length) return 0;
  const live = sending();
  const waiting = new Set(); // 这一遍已经投不进去的收件窗口：它后面排着的一律不插队
  function enqueueReply(item, who, why, reason) {
    const reply = queue.reply(item, reason, now);
    if (!reply) return;
    recordReply(reply, 'queued', notices);
    items.push(reply);
    write({ ...who, kind: 'skip', why, how: 'give-up', result: 'queued' });
  }
  let done = 0;
  for (const item of items) {
    const lane = item.to.client + '/' + item.to.sessionId;
    const who = { client: item.to.client, session: item.to.sessionId, pane: item.to.paneId, what: 'tell' };
    const over = now - item.at >= TELL_TIMES.giveUpMs;
    if (waiting.has(lane) && !(item.reply && over)) continue;
    if (!live) {
      if (!over) waiting.add(lane);
      write({ ...who, kind: 'would', how: over ? 'give-up' : 'message' });
      continue;
    }
    if (item.reply && over) {
      recordReply(item, 'expired', notices);
      write({ ...who, kind: 'skip', why: 'stuck', how: 'give-up', result: 'expired' });
      queue.remove(item);
      continue;
    }
    if (over) {
      const reason = '排了 ' + Math.round((now - item.at) / 60_000) + ' 分钟，' + (item.why || '对方一直没能收话');
      enqueueReply(item, who, 'stuck', reason);
      continue;
    }
    let sent;
    const key = (item.reply ? 'tell-return/' : 'tell/') + item.id;
    try { sent = await deliver({ client: item.to.client, sessionId: item.to.sessionId, text: item.text, key, whenBusy: item.urgent ? 'now' : 'queue', limit: TELL_TEXT_MAX }); }
    catch { sent = { how: 'error', delivery: 'blocked', detail: '发送时出错' }; }
    if (reached(sent)) {
      if (item.reply) recordReply(item, 'sent', notices);
      else {
        clearNotice('tell/' + item.id, notices);
        recordTellSent({
          at: now, id: item.id, from: item.from, fromName: item.fromName, fromWorkspace: item.fromWorkspace ?? null,
          to: item.to, toName: item.toName, toWorkspace: item.toWorkspace ?? null, summary: item.text, urgent: item.urgent,
        }, { root: queue.root, now: () => now });
      }
      queue.remove(item);
      write({ ...who, kind: 'sent', how: sent.how });
      if (!item.reply) done++;
      continue;
    }
    if (sent?.how === 'gone' || sent?.delivery === 'gone') {
      if (item.reply) {
        recordReply(item, 'gone', notices);
        write({ ...who, kind: 'skip', why: 'gone', how: 'give-up', result: 'gone' });
        queue.remove(item);
      } else enqueueReply(item, who, 'gone', '对方窗口已经关了');
      continue;
    }
    waiting.add(lane);
    // 叫醒那一份的说法是冲着主窗写的，这里换个称呼照用
    const detail = String(sent?.detail ?? '').replaceAll('主窗', '对方');
    const why = detail.includes(item.text) ? '发送时出错' : detail.slice(0, 120) || item.why;
    queue.mark(item, why);
    if (item.why !== why) write({ ...who, kind: 'skip', why: 'waiting' }); // 原因变了才记一条，省得每分钟一条
  }
  return done;
}
