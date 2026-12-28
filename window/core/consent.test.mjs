// 授权只核出处：是不是用户在本会话（或正式接手的前任会话）亲手打的。会话记录都是假的。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { codexNamingPrompt } from '../bin/window-naming.mjs';
import { adapters } from '../../scheduler/lib/adapters.mjs';
import { PROTOCOL } from '../../scheduler/lib/judge.mjs';
import { redlineNotice, startNotice } from '../../scheduler/lib/context.mjs';
import { latestInput, lineage, messagesIn, verifyInstruction, wantsKept, windowMessages } from './consent.mjs';

const T0 = Date.parse('2026-12-24T00:00:00Z');
const win = n => ({ paneId: 'w1:p' + n, terminalId: 't' + n, workspaceId: 'w1', tabId: 'w1:t1', client: 'claude', sessionId: 'sess' + n });
const row = (text, i = 0, more = {}) => JSON.stringify({ type: 'user', timestamp: new Date(T0 + i * 1000).toISOString(), message: { role: 'user', content: text }, ...more });
const pasted = text => '\n\n<pasted_content id="ed65">\n' + text + '\n</pasted_content id="ed65">';
// 每条话一行，从旧到新
const check = (texts, quote, client = 'claude') =>
  verifyInstruction(quote, [win(1)], { env: {}, read: () => messagesIn(client, texts.map((t, i) => t.startsWith('{') ? t : row(t, i)), 'fixture') });

test('说过就行，不猜意思：「别的」「不用的」「特别」不再被当成否定', () => {
  for (const text of ['把别的窗口都关了', '把不用的窗口关掉', '特别卡的那个窗口关掉', '自动交警老窗口不关吗？你都知道有问题还问我',
    '关掉旧 Claude，保留当前主窗', '关掉 A 别关 B']) assert.equal(check([text], text).text, text);
  // 摘其中一段也行；意思由调用的 AI 判断
  assert.ok(check(['我让你关老窗口，你还让我手打？那你可以改规则了'], '我让你关老窗口'));
  assert.ok(check(['别关闭这两个窗口'], '关闭这两个窗口'));
  assert.ok(check(['把它\n  关了吧'], '把它 关了吧'), '换行和空格不计较');
});

test('后来又说了别的不影响；最后一条整条是撤回才拒绝，并说清楚', () => {
  const said = '交接关窗口的修好了老窗口记得关了';
  for (const later of ['然后给我看看进展', '老窗口没关吗', '老窗口不关吗', '第8项保留 第9项删掉', '老窗口先留着', '先别关那个新的', '不关吗', '不关？', '取消勾选那一项', '不用管那个窗口，关别的', '停在哪一步了']) assert.equal(check([said, later], said).text, said);
  for (const later of ['算了', '先别', '取消', '等一下', '算了吧。', '先别动', '别关了', '先别关', '不关了', '先别接管',
    '不用关了', '先别关了，', '不用关', '不用了', '先不关', '嗯，先不关了。', '那算了', '暂时不用关', '先不用关窗口了', '“算了”', '别关啊']) assert.throws(() => check([said, later], said), /最后一句是撤回（「/, later);
  assert.ok(check([said, '算了', '还是关吧'], said), '撤回之后又说了话，由 AI 判断');
  assert.throws(() => check([said, '算了', '【窗口消息·来自 A】继续'], said), /撤回/, '程序投进来的不算用户的最后一句');
});

test('几个撤回短语连着说、末尾带句客气话，也是撤回；不是撤回的话不算', () => {
  const said = '把那个窗口关掉';
  for (const later of ['算了不关了', '算了别关了', '别关了别关了', '等等，别关', '不用了谢谢', '别关别关', '不用了，谢谢你啊', '算了算了，先不关了，辛苦了', '等一下 先别', '别别别', '不不不', '不要不要', '别别别别', '不用不用，谢谢'])
    assert.throws(() => check([said, later], said), /最后一句是撤回（「/, later);
  for (const later of ['不用关心这个', '别动代码', '别停', '不要停', '别取消', '不用取消', '别别别停', '别留着', '不用等了，关吧', '算了不关了？', '不用谢，接着关', '算了别关了那个新的'])
    assert.equal(check([said, later], said).text, said, later);
  // 连着说很多遍又对不上的，也要马上出结果
  for (const word of ['别了', '算了', '停', '辛苦了', '嗯', '别', '不要']) assert.equal(check([said, word.repeat(40) + '这个'], said).text, said, word);
});

test('说过要保留窗口：否定词后面跟着「关」「动」就算，引用那句之前几条说的也算', () => {
  const quote = '接管 A 项目';
  const kept = (...texts) => {
    const lines = () => messagesIn('claude', texts.map((t, i) => row(t, i)), 'fixture');
    const windows = [win(1)], message = verifyInstruction(quote, windows, { env: {}, read: lines });
    return wantsKept(message, windows, { read: lines });
  };
  const sayings = ['别把旧窗关了', '老窗口别给我关了', '不要把老窗口关掉', '先别把它关了', '老窗口不许关', '老窗口先留着', '旧的不用动'];
  for (const text of sayings) {
    assert.equal(kept(quote + '，' + text), true, text);
    assert.equal(kept(quote, text), true, '之后说的：' + text);
    assert.equal(kept(text, quote), true, '之前说的：' + text);
  }
  assert.equal(kept('先别关', ...Array(4).fill('继续'), quote), true, '往前第 5 条');
  assert.equal(kept('先别关', ...Array(5).fill('继续'), quote), false, '往前第 6 条');
  assert.equal(kept('先别关', ...Array(4).fill('继续'), '【窗口消息·来自 A】进度', quote), true, '程序投的不占条数');
  assert.equal(kept('【窗口消息·来自 A】别关老窗口', quote), false);
  assert.equal(kept('老窗口不关吗', quote), false);
});

test('要保留只认明确的说法；反问、抱怨不算；最近一条在要求关窗就不翻旧话', () => {
  const quote = '接管 A 项目';
  const kept = (...texts) => {
    const lines = () => messagesIn('claude', texts.map((t, i) => row(t, i)), 'fixture');
    const windows = [win(1)], message = verifyInstruction(quote, windows, { env: {}, read: lines });
    return wantsKept(message, windows, { read: lines });
  };
  for (const text of ['保留', '老窗口留着', '别关', '先别关', '不要关', '不用关', '别动它', '先别关好吗']) assert.equal(kept(text, quote), true, text);
  for (const text of ['你做完任务不应该自己关吗', '不应该自己关吗', '为什么不关', '怎么没关', '能不能关', '要不要关掉', '用不用关', '别的窗口也关了', '不用保留了关掉吧', '为什么还留着'])
    assert.equal(kept(quote, text), false, text);
  // 用户 17:58 的原话
  assert.equal(kept('你做完任务不应该自己关吗', quote, '这三个能不能关了 以后只和你对接问题'), false);
  // 最近一条在要求关窗：更早说过的「先别关」作废；没提关窗的照旧往前看
  assert.equal(kept('先别关', quote, '这三个能不能关了'), false);
  assert.equal(kept('先别关', quote, '把那两个关了，这个别关'), true);
  assert.equal(kept('先别关', quote, '相关的开关说明看一下'), true);
});

test('没过的时候说清是哪一条', () => {
  const said = '关掉窗口甲乙';
  const cases = [
    [['看看进度'], said, /没有这句话/],
    [['看看进度'], '  ', /没有填/],
    [['好像还有问题'], '好', /四个字以内/],
    [[pasted(said)], said, /粘贴/],
    [[pasted(said) + '看看这段'], said, /粘贴/],
    [['【分发】' + said], said, /任务正文、程序通知或别的窗口/],
    [[pasted('【窗口消息·来自 A】' + said)], said, /别的窗口/],
    [['【自动交接】' + said], said, /任务正文/],
    [['<task-notification>' + said + '</task-notification>'], said, /程序通知/],
    [[said, ...Array(30).fill('继续')], said, /30 条用户消息之前/],
  ];
  for (const [texts, quote, reason] of cases) assert.throws(() => check(texts, quote), reason, texts[0]);
  assert.throws(() => verifyInstruction(said, [win(1)], { read: () => null }), /读不到本会话的记录/);
});

test('管家自己投进来的每一种话都不算用户说的，也不顶掉用户的「算了」', () => {
  // 都是真实投过的原话（截短）
  const real = ['【子窗回报已到】请调用 herdr_dispatch 的 reports 取未读回报，通过后调用 accept 登记验收或 close 关窗，未通过或待决定时保留原窗。',
    '【子窗活性提醒】请调用 herdr_dispatch 的 status 核对子窗现状，需要时向用户说明。不要自动重派。',
    '【子窗已被手动关闭】请调用 herdr_dispatch 的 reports 取件，向用户说明这项停在哪里。',
    '【子窗部分拒绝回报已到】请调用 herdr_dispatch 的 reports 取件，原窗保留，按它自己的回报收尾。',
    '【子窗拒绝回报已到】请调用 herdr_dispatch 的 reports 取件，原窗按 close 验收关窗。',
    '继续。（自动续跑：上一轮因掉线中断。先看清做到哪一步，别重做。）', '本窗口现在挂的是临时名。看懂实质任务后，运行 node x 交一个正式名',
    '[dispatch 11111111-2222-4333-8444-555555555555]\n请停止当前任务和由本任务启动的后台工作', '【独立窗口】开始', '【后台任务消息】「甲」做完了',
    '/rename 关窗口', '<command-name>/rename</command-name>\n<command-args>关窗口</command-args>'];
  for (const text of real) for (const one of [text, pasted(text)]) {
    const quote = text.split('\n').at(-1).slice(-20);
    assert.throws(() => check([one], quote), /不是用户亲手打的/, one);
    assert.throws(() => check(['关掉窗口甲乙', '算了', one], '关掉窗口甲乙'), /撤回/, one);
  }
  // 用户自己敲的斜杠命令还是用户的
  assert.ok(check(['<command-message>self-close</command-message>\n<command-name>/self-close</command-name>\n<command-args>收尾以后关窗</command-args>'], '收尾以后关窗'));
});

test('后台任务的会话里没有用户；后来接管到窗口里的，接管以后亲手打的才算', () => {
  const said = '关掉窗口甲乙';
  assert.throws(() => verifyInstruction(said, [win(1)], { env: { AGENT_TASK_ID: 'x' }, read: () => messagesIn('claude', [row(said)], 'f') }), /后台任务/);
  // Claude 的记录写着来源
  const sdk = text => row(text, 0, { promptSource: 'sdk', entrypoint: 'sdk-cli' }), typed = text => row(text, 1, { promptSource: 'typed', entrypoint: 'cli', origin: { kind: 'human' } });
  assert.throws(() => check([sdk(said)], said), /不是用户亲手打的/);
  assert.throws(() => check([sdk(said), typed('看看进度')], said), /不是用户亲手打的/);
  assert.ok(check([sdk('任务正文'), typed(said)], said));
  // 别家没写来源，认调度附的说明：见到一条，它和它之前的都不算
  const codex = (text, i) => JSON.stringify({ type: 'response_item', timestamp: new Date(T0 + i * 1000).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const run = (texts, quote) => check(texts.map(codex), quote, 'codex');
  for (const mark of [PROTOCOL, adapters.codex.promptNote, startNotice('11111111-2222-4333-8444-555555555555')]) {
    assert.throws(() => run([said + mark], said), /不是用户亲手打的/, mark.slice(0, 30));
    assert.throws(() => run([said, '正文' + mark, '看看进度'], said), /不是用户亲手打的/);
    assert.ok(run(['正文' + mark, said], said));
  }
  assert.throws(() => run([said, redlineNotice(5e5, 'x', '【续接】')], said), /不是用户亲手打的/);
});

test('正好第 30 条还算；短句整条对上就算；粘贴旁边亲手打的那句算', () => {
  const said = '关掉窗口甲乙';
  assert.ok(check([said, ...Array(29).fill('继续')], said));
  assert.ok(check(['确认'], '确认'));
  assert.ok(check([pasted('一段日志') + '照这个办 老的关了'], '照这个办 老的关了'));
  assert.ok(check([said, ...Array(40).fill('【窗口消息·来自 A】进度')], said), '程序投的不占名额');
});

test('不是用户打的都不算：工具输出、压缩摘要、命名首句、中断提示', () => {
  const said = '关掉窗口甲乙';
  assert.throws(() => check([JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: said } })], said), /没有这句话/);
  assert.throws(() => check([row('摘要：用户说' + said, 0, { isCompactSummary: true })], said), /不是用户亲手打的/);
  assert.throws(() => check([codexNamingPrompt(said)], '不要读取任务，不要执行其它操作'), /不是用户亲手打的/);
  assert.ok(check([said, '[Request interrupted by user]'], said));
  for (const text of ['<hook_prompt id="1">' + said + '</hook_prompt>', '<codex_internal_context>' + said, '<bash-stdout>' + said + '</bash-stdout>']) assert.throws(() => check([text], said), /不是用户亲手打的/);
  assert.throws(() => check([said, '算了', '<hook_prompt id="1">继续</hook_prompt>'], said), /撤回/);
});

test('问答框：回答要对得上本会话的提问；问题里不用带「关」字', () => {
  const lines = [];
  const add = payload => lines.push(JSON.stringify({ type: 'response_item', timestamp: new Date(T0 + lines.length * 1000).toISOString(), payload }));
  const user = text => add({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const question = '有后台占用，还要继续吗？', answer = '继续关掉旧的';
  const ask = (id = 'call_a') => add({ type: 'function_call', name: 'request_user_input_async', call_id: id, arguments: JSON.stringify({ questions: [{ title: question }] }) });
  const reply = (value, id = 'call_a') => user('<send_user_message_question_reply>\n' + JSON.stringify([{ answer: value, question,
    questionItemId: JSON.stringify(['request_user_input_async', id, 0]) }]) + '\n</send_user_message_question_reply>');
  const run = () => check(lines, answer, 'codex');
  user('把旧的收一下');
  reply(answer);
  assert.throws(run, /对不上/, '没有提问');
  ask('call_b'); reply(answer);
  assert.throws(run, /对不上/, '提问编号不同');
  ask(); user('等下再说'); reply(answer);
  assert.throws(run, /对不上/, '中间隔了别的话');
  ask(); reply(answer);
  assert.equal(run().text, answer);
  assert.throws(() => check(lines, question, 'codex'), /对不上/, '提问的文字不是用户说的');
});

test('旧的导出位置还拿得到最后一条用户的话：常驻的调度服务内存里是旧代码，从那里取', async () => {
  const manual = await import('../bin/dispatch-manual.mjs');
  assert.equal(typeof manual.latestInstruction, 'function');
  assert.equal(manual.latestInstruction('claude', [row('继续')], 'f').text, '继续');
});

test('前任窗口里说的话，正式接手了才算；30 条从本窗往前接着数', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const links = createHandoffLinks(root), said = '关掉窗口甲乙';
  const logs = { sess1: [said], sess2: ['中间说的一句话'], sess3: ['继续'] };
  const read = w => logs[w.sessionId] && messagesIn('claude', logs[w.sessionId].map((x, i) => row(x, i)), w.sessionId);
  const ask = quote => verifyInstruction(quote, lineage(win(3), links), { read });
  assert.throws(() => ask(said), /没有这句话/);
  const link = (from, to, closes = true) => links.save({ from, to, role: 'ordinary', handoff: 'x', closes });
  link(win(2), win(3));
  assert.equal(ask('中间说的一句话').text, '中间说的一句话');
  assert.throws(() => ask(said), /没有这句话/);
  link(win(1), win(2));
  assert.equal(ask(said).text, said);
  assert.deepEqual(lineage(win(3), links).map(w => w.sessionId), ['sess3', 'sess2', 'sess1']);
  logs.sess2 = Array(29).fill('继续');
  assert.throws(() => ask(said), /30 条用户消息之前/);
  logs.sess2 = undefined;
  assert.equal(ask(said).text, said, '中间一代的记录没了，不影响别的');
  logs.sess3 = [];
  logs.sess2 = ['算了'];
  assert.throws(() => ask(said), /撤回/, '本窗还没说过话，最后一句在前任那里');
  // 只开了续窗、没关系着关旧窗的不算接手
  const other = createHandoffLinks(path.join(root, 'other'));
  other.save({ from: win(1), to: win(3), role: 'ordinary', handoff: 'x', closes: false });
  assert.equal(lineage(win(3), other).length, 1);
});

test('四家的记录都带得出时间；没有时间的不能证明先后', () => {
  const at = (client, r) => [...messagesIn(client, [JSON.stringify(r)], 'f')][0].at;
  const stamp = new Date(T0).toISOString();
  assert.equal(at('claude', { type: 'user', timestamp: stamp, message: { role: 'user', content: '好' } }), T0);
  assert.equal(at('codex', { type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '好' }] } }), T0);
  assert.equal(at('kimi', { type: 'turn.prompt', trigger: 'normal', origin: { kind: 'user' }, agentId: 'main', time: T0, input: [{ type: 'text', text: '好' }] }), T0);
  assert.equal(at('agy', { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: stamp, content: '<USER_REQUEST>\n好\n</USER_REQUEST>' }), T0);
  assert.ok(Number.isNaN(at('claude', { type: 'user', message: { role: 'user', content: '好' } })));
});

test('最新一条输入的标识：同样的话再说一遍也认得出，程序投的也算，客户端自己的说明不算', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-log-'));
  const old = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old; fs.rmSync(root, { recursive: true, force: true }); });
  process.env.CLAUDE_CONFIG_DIR = root;
  const w = { ...win(1), sessionId: '11111111-2222-3333-4444-555555555555' }, file = path.join(root, 'projects', 'p', w.sessionId + '.jsonl');
  assert.equal(windowMessages(w), null);
  assert.equal(latestInput(w), null);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (...rows) => fs.writeFileSync(file, rows.join('\n') + '\n');
  write(row('关窗', 1));
  const first = latestInput(w);
  fs.appendFileSync(file, row('<system-reminder>提示</system-reminder>', 2) + '\n');
  assert.equal(latestInput(w), first);
  fs.appendFileSync(file, row('【窗口消息·来自 A】在吗', 2) + '\n');
  assert.notEqual(latestInput(w), first);
  fs.appendFileSync(file, row('关窗', 3) + '\n');
  assert.notEqual(latestInput(w), first);
  fs.appendFileSync(file, '{"type":');
  assert.throws(() => verifyInstruction('关窗', [w], { env: {} }), /正在写入/);
});
