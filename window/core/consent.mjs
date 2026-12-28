// 用户授权：只核出处，不猜意思。手动关窗和指定接管都用它。
//
// 通过的条件只有一个：instruction 是用户亲手打过的话，出自本会话，或本窗正式接手的前任会话，在最近 30 条用户消息之内。
// 是不是在要求关窗、关哪个、有没有改主意，由调用的 AI 看上下文判断，写在工具说明里（用户 2026-12-22、12-24 定）。
// 唯一的例外：用户最后一条话整条就是「算了」「先别」这类撤回，一律不放行。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { sameWindow } from '../bin/window-identity.mjs';
import { agentOf } from '../../src/agents/index.mjs';
import { captureCursor, userTurnText } from '../bin/dispatch-native-evidence.mjs';
import { isProgramText, isScheduledText } from './program-text.mjs';
import { unwrapPasted } from '../lib/pasted.mjs';

export const QUOTE_LIMIT = 30; // 往回找多少条用户的话
const TAIL = 8 * 1024 * 1024;
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const spaced = text => String(text ?? '').replace(/\s+/g, ' ').trim();

// 用户亲手打的部分，粘贴进来的不算。
const typedPart = text => text.replace(/<pasted_content\b[\s\S]*?(?:<\/pasted_content[^>]*>|$)/g, '\n').trim();
// 客户端自己写进用户输入里的说明，不是谁投进来的话。
const CLIENT_NOTE = /^(?:<system-reminder>|<(?:local-command|bash)-std(?:out|err)>|<hook_prompt\b|<codex_internal_context\b|<turn_aborted>)/;
// 这条输入是谁的：user 用户；program 程序、别的窗口或调度投的；client 客户端自己的说明。管家投的话认投话那边的登记。
function sourceOf(client, row, text) {
  const plain = unwrapPasted(text).trim(), own = agentOf(client).window;
  if (row.isCompactSummary || CLIENT_NOTE.test(plain) || own?.injected?.(plain)) return 'client';
  // 有的客户端自己记着来源
  if (own?.byProgram?.(row)) return 'program';
  return isProgramText(plain) || /^(?:<task-notification>|\[Request interrupted)/.test(plain) ? 'program' : 'user';
}
// 整条就是撤回：一个或几个撤回短语连起来，中间可以有标点和空格，末尾可以带句客气话。只认整条，不拆开找否定词。
// 带问号的是在问或在催，不算。光一个否定（别、不要）后面不能直接接别的短语：「别停」「别取消」意思正相反。
const BARE = '先?(?:(?:不要)+|(?:不用)+|(?:不必)+|不+|别+)'; // 同一个否定连着说（「别别别」）算一个
const ACT = '(?:算|先?(?:停一下|停下|停|取消|撤回|暂缓|保留|留着|等等|等一下|等下|别动|不动)' +
  '|(?:先|暂时|暂且)?(?:不要|不用|不必|别|不)(?:再)?(?:关掉|关闭|关|接管|接手)(?:它们|它|窗口|窗)?)';
const PARTICLE = '[了吧啊呀啦哈嘛哦]';
const SEP = '[\\s\\p{P}\\p{S}]';
const LEAD = '(?:(?:嗯|哦|额|哎|唉|啊|那就|那|还是)' + SEP + '*)*';
const OPEN = '(?:' + ACT + PARTICLE + '*|' + BARE + PARTICLE + '+)'; // 后面可以直接接下一个
const POLITE = '(?:' + SEP + '*(?:谢谢|多谢|感谢|谢(?=了)|辛苦|麻烦|抱歉|不好意思)(?:你|您)?' + PARTICLE + '*)*';
const WITHDRAWN = new RegExp('^' + LEAD + '(?:(?:' + OPEN + SEP + '*|' + BARE + SEP + '+)' + LEAD + ')*(?:' + OPEN + '|' + BARE + ')' + POLITE + '$', 'u');
export const withdrawn = text => !/[?？]/.test(text) && WITHDRAWN.test(text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, ''));

// Read only the user's answer, never search the question or serialized tool
// output for consent. Reject ambiguous envelopes and mismatched call IDs.
export function userInstruction(text, findCall) {
  const source = text.trim();
  if (!source.includes('send_user_message_question_reply')) return source;
  const match = /^<send_user_message_question_reply>\s*([\s\S]+?)\s*<\/send_user_message_question_reply>$/.exec(source);
  if (!match) return null;
  try {
    const items = JSON.parse(match[1]);
    if (!Array.isArray(items) || items.length !== 1) return null;
    const { answer, question, questionItemId } = items[0];
    const ref = JSON.parse(questionItemId);
    if (!Array.isArray(ref) || ref.length !== 3) return null;
    const [name, id, index] = ref;
    if (name !== 'request_user_input_async' || !id || typeof id !== 'string' || !Number.isSafeInteger(index) || index < 0) return null;
    const call = findCall(id);
    if (call?.type !== 'function_call' || call.name !== name || call.call_id !== id) return null;
    const prompt = JSON.parse(call.arguments).questions?.[index];
    if (!question || prompt?.title !== question || typeof answer !== 'string') return null;
    return answer.trim() || null;
  } catch { return null; }
}

// 提问必须就在这条回答之前的那一轮里
function questionBefore(client, lines, i) {
  return id => {
    if (!agentOf(client).window?.asksInLog) return null;
    for (let j = i - 1; j >= 0; j--) {
      if (!lines[j].trim()) continue;
      const entry = JSON.parse(lines[j]);
      if (userTurnText(client, entry).trim()) break;
      if (entry.type === 'response_item' && entry.payload?.type === 'function_call' && entry.payload.call_id === id) return entry.payload;
    }
    return null;
  };
}

/**
 * 从新到旧给出会话里每一条用户身份的输入：{ source, text, typed, id, at }。
 * source：user 用户发的（typed 是亲手打的部分）；program 程序或别的窗口投的；client 客户端自己的说明；answer 对不上提问的问答框回答。
 * id 是内部标识；ref 是这一行在会话记录里的编号，不是每家都有。
 */
export function* messagesIn(client, lines, identity) {
  let scheduled = false; // 从新往旧走，见到调度投的一条，再往前的也都是调度投的（后台任务后来被接管到窗口里）
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    const row = JSON.parse(lines[i]);
    const raw = userTurnText(client, row).trim();
    if (!raw) continue;
    const text = userInstruction(raw, questionBefore(client, lines, i));
    const human = row.origin?.kind === 'human';
    scheduled ||= !human && isScheduledText(raw);
    const source = text === null ? 'answer' : scheduled && !human ? 'program' : sourceOf(client, row, text);
    const time = row.timestamp ?? row.created_at ?? row.time;
    yield { source, text: text ?? raw, ref: row.uuid ?? row.payload?.id ?? row.id ?? null, typed: source === 'user' ? typedPart(text) : '',
      id: hash([identity, row.timestamp || row.time || row.uuid || '', text]), at: typeof time === 'number' ? time : Date.parse(time ?? '') };
  }
}

/** 最后一条输入。是程序投的、或对不上提问的回答，返回 null。低额度授权也用它。 */
export function latestInstruction(client, lines, identity) {
  const { value } = messagesIn(client, lines, identity).next();
  return value?.source === 'user' ? { text: value.text, id: value.id } : null;
}

/** 一个窗口的会话记录里的输入，从新到旧。记录读不到返回 null。 */
export function windowMessages(w) {
  const cursor = captureCursor(w);
  if (!cursor) return null;
  const fd = fs.openSync(cursor.file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(cursor.offset, TAIL));
    const st = fs.fstatSync(fd, { bigint: true });
    if (st.dev + '/' + st.ino !== cursor.identity || fs.readSync(fd, buf, 0, buf.length, cursor.offset - buf.length) !== buf.length) return null;
    const lines = buf.toString().split('\n');
    if (cursor.offset > buf.length) lines.shift();
    return messagesIn(w.client, lines, cursor.identity);
  } finally { fs.closeSync(fd); }
}

/** 会话里最新一条输入的标识，谁发的都算。关窗前后各取一次，不一样就是又有话进来了。 */
export function latestInput(w, read = windowMessages) {
  for (const m of read(w) ?? []) if (m.source !== 'client') return m.id + '@' + m.at;
  return null;
}

/** 本窗，加上它正式接手的前任，从新到旧。登记读不了就只算本窗。 */
export function lineage(w, links) {
  const chain = [w];
  try {
    for (let current = w; current;) {
      const link = links?.find(current.sessionId).find(l => l.closes && sameWindow(l.to, current));
      current = link && !chain.some(x => sameWindow(x, link.from)) ? link.from : null;
      if (current) chain.push(current);
    }
  } catch { /* 只算已经找到的 */ }
  return chain;
}

function* chained(windows, read) {
  for (const w of windows) {
    const found = read(w);
    if (!found && w === windows[0]) throw Error('读不到本会话的记录，核不了用户原话，稍后再试');
    try { for (const m of found ?? []) yield { ...m, session: w.sessionId }; }
    catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      if (w === windows[0]) throw Error('本会话的记录正在写入，读不全，稍后再试');
    }
  }
}

// 只认明确要保留的说法：保留、留着这一类，和「别 / 不要 / 不用 / 不许」后面十来个字之内的「关」「动」。
// 反问、抱怨不算（「不应该自己关吗」「为什么不关」「怎么没关」「能不能关」）。
const KEEPING = /(?<!不用|不要|不必|没必要)保留|留着|留下|先留|(?:先不|暂不|暂时不)关|(?:(?<![特分区级性另])别(?![的人])|(?<!要)不要|(?<!用)不用|不许|不准)(?:(?!保留|留)[^,，。！!?？;；\n]){0,12}?(?:关|动|收窗|退出)/;
const COMPLAINING = /为什么|为啥|怎么|难道|干嘛|干吗|应该|[^好行以](?:吗|么)[?？]?$/;
const keeps = text => text.split(/(?<=[?？])|[,，。！!;；\n]/).some(part => KEEPING.test(part) && !COMPLAINING.test(part.trim()));
// 在要求关窗。「开关」「相关」「关于」「关系」「关键」不算
const CLOSING = /(?<![开相有机海无])关(?:掉|了|吧|闭|上|窗|一下|一关|它|吗|么)|(?:能|可以|帮我|自己|应该|该|都|没|不)关(?![于系键注联])|把[^，。\n]{0,12}关(?![于系键注联])/;
const EARLIER_KEPT = 5; // 引用那句之前再往回看几条用户亲手打的话
/** 引用那句之前几条、那句本身和之后的话里，用户有没有说过要保留窗口。message 是 verifyInstruction 的返回。 */
export function wantsKept(message, windows, { read = windowMessages } = {}) {
  let earlier = -1; // 过了引用的那句以后又看了几条
  let newest = true;
  for (const m of chained(windows, read)) {
    const quoted = earlier < 0 && m.id === message.id && m.at === message.at;
    if (!quoted && (m.source !== 'user' || !m.typed)) continue;
    if (quoted || earlier >= 0) earlier++;
    if (keeps(m.typed)) return true;
    // 用户最近一条本身就在要求关窗，以它为准，不再往前翻旧话
    if (newest && m.source === 'user' && m.typed) {
      if (CLOSING.test(m.typed)) return false;
      newest = false;
    }
    if (earlier >= EARLIER_KEPT) break;
  }
  return false;
}

const REFUSED = {
  short: '这句话只有四个字以内，得是用户某一条消息的全文才算。换一句更长的原话',
  pasted: '这句话出自用户粘贴的内容，不是用户亲手打的',
  program: '这句话出自任务正文、程序通知或别的窗口的消息，不是用户亲手打的',
  answer: '这句话出自问答框，但和本会话里的提问对不上',
  client: '这句话出自客户端自己写的说明，不是用户亲手打的',
  old: '这句话在最近 ' + QUOTE_LIMIT + ' 条用户消息之前，太久了',
  none: '最近 ' + QUOTE_LIMIT + ' 条用户消息里没有这句话，要逐字照抄',
};

/**
 * 核一句用户原话，通过返回它所在的那条消息，不通过抛出原因。
 * @param {object[]} windows lineage() 的结果，头一个是本窗
 */
export function verifyInstruction(instruction, windows, { read = windowMessages, env = process.env } = {}) {
  if (env.AGENT_TASK_ID) throw Error('没有执行：这是后台任务的会话，里面没有用户，收到的话都是程序投的');
  const quote = spaced(instruction);
  const refuse = why => { throw Error('instruction 没通过：' + why + '。摘用户真说过的一句就行，说法不限，别让用户重打'); };
  if (!quote) refuse('没有填');
  let newest = true, looked = 0, near = 'none', hit;
  for (const m of chained(windows, read)) {
    if (m.source !== 'user') {
      if (near === 'none' && spaced(m.text).includes(quote)) near = m.source;
      continue;
    }
    const typed = spaced(m.typed);
    if (newest && typed) {
      if (withdrawn(typed)) throw Error('没有执行：用户最后一句是撤回（「' + typed + '」）');
      newest = false;
    }
    looked++;
    if (!hit && (quote.length <= 4 ? typed === quote : typed.includes(quote))) {
      if (looked > QUOTE_LIMIT) refuse(REFUSED.old);
      hit = m;
    }
    if (hit && !newest) return hit;
    if (near === 'none') near = typed.includes(quote) ? 'short' : spaced(m.text).includes(quote) ? 'pasted' : 'none';
  }
  return hit ?? refuse(REFUSED[near]);
}
