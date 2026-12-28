// 排着没投进去的窗口消息：存档、巡查按先后投、收场。不连真的 Herdr，deliver 是假的。
import '../test/guarded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deliver } from '../bin/notify-window.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { createNotices } from './notices.mjs';
import { historyFile, readTellActivity } from './tell-history.mjs';
import { createTellQueue, deliverTells, TELL_TIMES } from './tell-queue.mjs';

const T0 = Date.parse('2026-12-25T10:43:05Z');
const win = (n, client = 'claude') => ({ paneId: 'w1:p' + n, client, sessionId: 'sess' + n });
const BUSY = { how: 'toast', delivery: 'blocked', detail: '主窗正忙、有草稿或在等选择' };

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-queue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const w = { now: T0, sending: true, results: new Map(), sent: [], rows: [] };
  w.queue = createTellQueue({ root: path.join(root, 'tells'), now: () => w.now });
  w.notices = createNotices({ root: path.join(root, 'notices'), now: () => w.now });
  w.put = (to, text, extra = {}) => w.queue.add({ to, toName: '乙窗', from: win(1), fromName: '甲窗', text, why: '对方输入框里有没发出去的字', ...extra });
  w.run = () => deliverTells({ queue: w.queue, notices: w.notices, now: w.now, sending: () => w.sending,
    write: (row) => w.rows.push(row),
    deliver: async (args) => { w.sent.push(args); return w.results.get(args.sessionId) ?? { how: 'woke', delivery: 'received', detail: '主窗已收到' }; } });
  return w;
}

test('巡查补投保留紧急档，旧文件仍按普通消息投', async t => {
  const w = world(t);
  w.put(win(2), '停手', {urgent:true});
  const {file, urgent, ...old} = w.put(win(3), '普通');
  fs.writeFileSync(file, JSON.stringify(old));
  await w.run();
  assert.deepEqual(w.sent.map(x=>x.whenBusy), ['now','queue']);
});

test('排着的由巡查投：投进去就删，日志里不留正文', async (t) => {
  const w = world(t);
  w.put(win(2), '【窗口消息·来自 甲窗】你改完了吗');
  assert.equal(await w.run(), 1);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].sessionId, 'sess2');
  assert.equal(w.sent[0].whenBusy, 'queue', '和叫醒主窗一样，Claude 干活时排队送');
  assert.ok(w.sent[0].text.includes('你改完了吗'));
  assert.deepEqual(w.queue.list(), []);
  assert.doesNotMatch(JSON.stringify(w.rows), /你改完了吗/);
  assert.deepEqual(w.rows.map((r) => [r.kind, r.what]), [['sent', 'tell']]);
});

test('按先后投：同一个收件窗口前面那条没投进去，后面的接着排；别的窗口不受影响', async (t) => {
  const w = world(t);
  w.put(win(2), '给乙的一'); w.put(win(2), '给乙的二'); w.put(win(3), '给丙的');
  assert.deepEqual(w.queue.list().map((x) => x.seq), [1, 2, 3]);
  w.results.set('sess2', BUSY);
  await w.run();
  assert.deepEqual(w.sent.map((s) => s.sessionId), ['sess2', 'sess3'], '乙那条投不进去，它后面排着的这一遍不试；丙的照投');
  assert.deepEqual(w.queue.list().map((x) => x.text), ['给乙的一', '给乙的二']);
  // 乙空下来了：这一遍把它的两条按先后都投掉
  w.results.delete('sess2');
  w.now += 60_000;
  assert.equal(await w.run(), 2);
  assert.deepEqual(w.sent.slice(2).map((s) => s.text), ['给乙的一', '给乙的二']);
  assert.deepEqual(w.queue.list(), []);
});

test('可能已经投进去的不再投；对方换了窗，送到续窗也算投到了', async (t) => {
  const w = world(t);
  w.put(win(2), '送了没核实到的');
  w.results.set('sess2', { how: 'toast', delivery: 'sending', detail: '已送进主窗，但没核实到它收到' });
  await w.run();
  assert.deepEqual(w.queue.list(), [], '可能已经进去了，不再投第二遍');
  await w.run();
  assert.equal(w.sent.length, 1);
  // 换窗：按会话编号找现在在哪、投到续窗，是 notify-window 的 deliver 做的，这里只认它的结果
  w.put(win(2), '给换了窗的');
  w.results.set('sess2', { how: 'woke', delivery: 'received', detail: '主窗已续窗到「续1·乙窗」（会话 sess9）。主窗已收到', sessionId: 'sess9', client: 'claude', name: '续1·乙窗' });
  assert.equal(await w.run(), 1);
  assert.deepEqual(w.queue.list(), []);
});

test('收件窗口没了：回话给发话窗口，告知里没有正文', async (t) => {
  const w = world(t);
  w.put(win(2), '【窗口消息·来自 甲窗】文件冻结了');
  w.results.set('sess2', { how: 'gone', delivery: 'gone', detail: '主窗已不在，也没有续窗' });
  await w.run();
  assert.deepEqual(w.queue.list(), []);
  const [told] = w.notices.list();
  assert.equal(told.kind, 'tell-undelivered');
  assert.match(told.text, /甲窗.*乙窗.*已经关了/s);
  assert.deepEqual(w.notices.pending(), []);
  assert.equal(w.sent[1].sessionId, 'sess1');
  assert.equal(w.sent[1].text, '你给「乙窗」（面板 w1:p2）的那句话没送到，原因是对方窗口已经关了，还要紧就重发。');
  assert.doesNotMatch(told.text, /文件冻结/);
});

test('排满 30 分钟：告诉发话窗口为什么没送到，不再投，正文不进告知', async (t) => {
  const w = world(t);
  w.put(win(2), '【窗口消息·来自 甲窗】文件冻结了');
  w.results.set('sess2', BUSY);
  await w.run();
  assert.equal(w.queue.list()[0].why, '对方正忙、有草稿或在等选择', '原因照抄回来，称呼换成对方');
  assert.deepEqual(w.rows.map((r) => r.why), ['waiting']);
  w.now += 60_000;
  await w.run();
  assert.deepEqual(w.rows.map((r) => r.why), ['waiting'], '原因没变就不再记一条');
  w.now = T0 + TELL_TIMES.giveUpMs;
  await w.run();
  assert.deepEqual(w.sent.map(s => s.sessionId), ['sess2', 'sess2', 'sess1']);
  assert.deepEqual(w.queue.list(), []);
  const [told] = w.notices.list();
  assert.match(told.text, /排了 30 分钟/);
  assert.match(told.text, /对方正忙、有草稿或在等选择/);
  assert.doesNotMatch(told.text, /文件冻结/);
  assert.equal(w.rows.at(-2).how, 'give-up');
});

test('巡查只记录时不投也不告知', async (t) => {
  const w = world(t);
  w.sending = false;
  w.put(win(2), '给乙的');
  await w.run();
  assert.deepEqual(w.sent, []);
  assert.deepEqual(w.notices.list(), []);
  assert.deepEqual(w.queue.list().map((x) => x.text), ['给乙的']);
  assert.deepEqual(w.rows.map((r) => [r.kind, r.how]), [['would', 'message']]);
});

test('存档：按收件窗口查前面排着的，坏文件跳过', async (t) => {
  const w = world(t);
  const first = w.put(win(2), '给乙的一');
  w.put(win(3), '给丙的');
  w.put(win(2), '给乙的二');
  assert.deepEqual(w.queue.pending(win(2)).map((x) => x.text), ['给乙的一', '给乙的二']);
  assert.deepEqual(w.queue.pending(win(4)), []);
  fs.writeFileSync(path.join(w.queue.root, 'bad.json'), '{');
  fs.writeFileSync(first.file, '{ 坏了');
  assert.deepEqual(w.queue.list().map((x) => x.text), ['给丙的', '给乙的二']);
});

// ---- 走真的 deliver，不用假的绕过去 ----
function realRig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-real-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const s = { prompts: [], toasts: [], clock: 1e12, confirms: true };
  const agent = { pane_id: 'w1:p2', tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: 'term-p2', agent: 'claude',
    agent_session: { kind: 'id', agent: 'claude', source: 'herdr:claude', value: 'sess2' },
    agent_status: 'idle', interactive_ready: true, terminal_title_stripped: '乙窗' };
  const deps = {
    root: path.join(root, 'state'), links: createHandoffLinks(path.join(root, 'links')), now: () => s.clock,
    sleep: async () => { s.onSleep?.(); },
    herdr: (group, cmd) => {
      if (group === 'agent' && cmd === 'list') return { result: { agents: [agent] } };
      if (group === 'agent' && cmd === 'get') return { result: { agent } };
      if (group === 'tab') return { result: { tab: { label: '乙窗', pane_count: 1 } } };
      throw Error('unexpected ' + group + ' ' + cmd);
    },
    screen: () => '❯',
    action: (group, cmd, pane, text) => { if (cmd === 'prompt') s.prompts.push(text); },
    cursor: () => ({ file: 'x' }),
    receipt: (kind, cursor, marker, text) => s.confirms && s.prompts.includes(marker + '\n' + text),
    queued: () => false, ended: () => false,
    show: (title, body) => { s.toasts.push(body); return true; },
  };
  return { s, deps };
}
const seats = { to: { paneId: 'w1:p2', client: 'claude', sessionId: 'sess2' }, toName: '乙窗',
  from: { paneId: 'w1:p1', client: 'claude', sessionId: 'sess1' }, fromName: '甲窗', why: '对方输入框里有没发出去的字' };

test('长消息排得进来也投得出去：tell 收多长，排队就投多长', async (t) => {
  const w = world(t);
  const r = realRig(t);
  // tell 的上限是 8000 字，加上「【窗口消息·来自 …】」开头；叫醒主窗那一份默认只收 2000
  const text = '【窗口消息·来自 甲窗】' + '很长的一段'.repeat(1600);
  assert.ok(text.length > 2000 && text.length < 9000);
  w.queue.add({ ...seats, text });
  const done = await deliverTells({ queue: w.queue, notices: w.notices, now: w.now, sending: () => true,
    write: (row) => w.rows.push(row), deliver: (args) => deliver(args, r.deps) });
  assert.equal(done, 1, '投出去了');
  assert.deepEqual(w.queue.list(), []);
  assert.equal(r.s.prompts.length, 1);
  assert.ok(r.s.prompts[0].endsWith(text), '一个字没少');
  assert.deepEqual(w.notices.list(), []);
});

test('别处正在办、还没往窗口送：留着下一遍，不当成已经送到', async (t) => {
  const w = world(t);
  const r = realRig(t);
  const item = w.queue.add({ ...seats, text: '【窗口消息·来自 甲窗】文件冻结了' });
  // 上一遍巡查被超时结束，登记停在 claimed：卡在换窗等待里就是这个样子
  let got; const stuck = new Promise((resolve) => { got = resolve; });
  const hung = { ...r.deps, links: { find: () => [], busy: () => true }, sleep: () => { got(); return new Promise(() => {}); } };
  deliver({ client: 'claude', sessionId: 'sess2', text: item.text, key: 'tell/' + item.id, whenBusy: 'queue', limit: 9000 }, hung).catch(() => {});
  await stuck;
  const done = await deliverTells({ queue: w.queue, notices: w.notices, now: w.now, sending: () => true,
    write: (row) => w.rows.push(row), deliver: (args) => deliver(args, r.deps) });
  assert.equal(done, 0);
  assert.deepEqual(w.queue.list().map((x) => x.id), [item.id], '没送过的留着下一遍再试');
  assert.equal(r.s.prompts.length, 0);
  assert.deepEqual(w.notices.list(), []);
});

test('回话遇到草稿，重启后再试，发到一次就收场', async t => {
  const w = world(t);
  const original = w.put(win(2), '正文不能外泄');
  w.results.set('sess1', BUSY);
  w.now += TELL_TIMES.giveUpMs;
  await w.run();
  const [reply] = w.queue.list();
  assert.equal(reply.reply, true);
  assert.equal(reply.id, original.id);
  assert.equal(reply.at, w.now);
  assert.equal(reply.tries, 1);
  assert.doesNotMatch(JSON.stringify([reply, w.sent, w.rows, w.notices.list()]), /正文不能外泄/);
  assert.deepEqual(w.sent.map(s => s.sessionId), ['sess1']);
  w.queue = createTellQueue({ root: w.queue.root, now: () => w.now });
  w.results.delete('sess1');
  w.now += 60_000;
  await w.run();
  await w.run();
  assert.deepEqual(w.sent.map(s => s.key), ['tell-return/' + original.id, 'tell-return/' + original.id]);
  assert.deepEqual(w.queue.list(), []);
  assert.equal(w.notices.list()[0].details.result, 'sent');
  assert.deepEqual(w.notices.pending(), []);
});

test('回话单独排满 30 分钟只留记录，发话窗口中途关闭才请用户问一句', async t => {
  for (const gone of [true, false]) {
    const w = world(t);
    w.put(win(2), '正文不能外泄');
    w.results.set('sess1', BUSY);
    w.now += TELL_TIMES.giveUpMs;
    await w.run();
    assert.equal(w.queue.list().length, 1);
    w.now += gone ? 60000 : TELL_TIMES.giveUpMs;
    if (gone) w.results.set('sess1', { how: 'gone', delivery: 'gone' });
    await w.run();
    await w.run();
    assert.equal(w.sent.length, gone ? 2 : 1);
    assert.deepEqual(w.queue.list(), []);
    assert.equal(w.notices.list().length, 1);
    assert.equal(w.notices.list()[0].details.result, gone ? 'gone' : 'expired');
    assert.equal(w.rows.at(-1).result, gone ? 'gone' : 'expired');
    const rows = w.notices.pending();
    assert.equal(rows.length, Number(gone));
    if (gone) assert.equal(rows[0].title + '，' + rows[0].text, '「甲窗」有句话没送到「乙窗」，「甲窗」也已经关了。在意的话到「乙窗」里问一句。');
  }
});

test('回话排在已有消息后面，后来发的消息排在回话后面', async t => {
  const w = world(t);
  w.put(win(2), '先发给乙', { toName: null });
  w.now += TELL_TIMES.giveUpMs;
  w.put(win(1), '排在前面', { from: win(3) });
  w.results.set('sess1', BUSY);
  await w.run();
  assert.deepEqual(w.sent.map(s => s.text), ['排在前面']);
  w.put(win(1), '排在后面', { from: win(4) });
  const messages = w.queue.pending(win(1)).map(x => x.text);
  assert.match(messages[1], /^你给面板 w1:p2的那句话没送到/);
  w.results.delete('sess1');
  await w.run();
  assert.deepEqual(w.sent.slice(1).map(s => s.text), messages);
});

test('旧格式原话和中途退出的回话都能恢复，真正投过的回话不重复送', async t => {
  const w = world(t);
  const r = realRig(t);
  fs.mkdirSync(w.queue.root);
  const file = path.join(w.queue.root, '000001-123456abcdef.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, seq: 1, id: '123456abcdef', at: T0, ...seats,
    to: win(3), toName: '丙', from: win(2), fromName: '乙', text: '旧正文' }));
  const [old] = w.queue.list();
  assert.equal(old.text, '旧正文');
  w.now += TELL_TIMES.giveUpMs;
  const reply = w.queue.reply(old, '对方窗口已经关了', w.now);
  assert.equal(w.queue.reply(old, '重复回话', w.now), null);
  w.queue = createTellQueue({ root: w.queue.root, now: () => w.now });
  assert.deepEqual(w.queue.list(), [reply]);
  // 模拟已送达后、清理文件前进程退出，投递函数按同一编号认回结果。
  await deliver({ client: reply.to.client, sessionId: reply.to.sessionId, text: reply.text,
    key: 'tell-return/' + reply.id, whenBusy: 'queue' }, r.deps);
  await deliverTells({ queue: w.queue, notices: w.notices, now: w.now, sending: () => true,
    write: row => w.rows.push(row), deliver: args => deliver(args, r.deps) });
  assert.equal(r.s.prompts.length, 1);
  assert.deepEqual(w.queue.list(), []);
  assert.equal(w.notices.list()[0].details.result, 'sent');
});

test('巡查送达普通窗口消息后记入互发流水摘要，回话不记入且流水写入失败不阻塞投递', async (t) => {
  const w = world(t);
  w.put(win(2), '【窗口消息·来自 甲窗】' + '正文'.repeat(120), { fromWorkspace: 'proj-x', toWorkspace: 'proj-x', urgent: true });
  assert.equal(await w.run(), 1);
  const { tells, pending } = readTellActivity({ root: w.queue.root });
  assert.deepEqual(pending, []);
  assert.equal(tells.length, 1);
  assert.equal(tells[0].fromWorkspace, 'proj-x');
  assert.equal(tells[0].toWorkspace, 'proj-x');
  assert.equal(tells[0].urgent, true);
  assert.equal(tells[0].state, 'sent');
  assert.equal(Array.from(tells[0].summary).length, 140);
  assert.ok(!tells[0].summary.includes('窗口消息·来自'));

  // 回话投达不写入互发流水
  w.put(win(3), '【窗口消息·来自 甲窗】收件已关');
  w.results.set('sess3', { how: 'gone', delivery: 'gone' });
  await w.run();
  assert.equal(readTellActivity({ root: w.queue.root }).tells.length, 1);

  // history.jsonl 不可写时静默忽略，不阻塞巡查送达
  fs.rmSync(historyFile(w.queue.root), { force: true });
  fs.mkdirSync(historyFile(w.queue.root));
  w.put(win(2), '【窗口消息·来自 甲窗】写入失败也照投');
  assert.equal(await w.run(), 1);
  assert.deepEqual(w.queue.list(), []);
});
