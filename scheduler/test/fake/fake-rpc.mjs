// 假 Codex app-server 和假 ACP（agy、Kimi 同一协议）的最小应答，不联网。故障词同 fake-claude（含 LONG、WORK 加 no-quota 文件）。
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline'; import { spawn } from 'node:child_process';
const [kind, ...argv] = process.argv.slice(2);
const dir = process.env.CODEX_HOME || process.env.FAKE_HOME || process.env.KIMI_CODE_HOME;
const log = (o) => { try { fs.appendFileSync(path.join(dir, 'fake.jsonl'), JSON.stringify({ pid: process.pid, kind, ...o }) + '\n'); } catch {} };
if (argv.includes('--version')) { console.log(kind === 'codex' ? 'codex-cli 0.199.0' : '1.5.25'); process.exit(0); }
log({ call: 'start', argv, kimiEffort: process.env.KIMI_MODEL_THINKING_EFFORT, env: Object.keys(process.env).filter((k) => /_PROXY$/i.test(k)) });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const note = (method, params) => out({ jsonrpc: '2.0', method, params });
const thread = { id: '00000000-0000-7000-8000-' + String(process.pid).padStart(12, '0'), preview: '', modelProvider: 'openai', createdAt: 1, updatedAt: 1, status: { type: 'idle' }, path: null, cwd: process.cwd(), cliVersion: '0.199.0', source: 'appServer', turns: [] };
let pending = null, turns = 0;
const redline = (t) => /到红线了/.test(t);
const sleepOf = (t) => /LONG/.test(t) && !/续接说明：/.test(t) ? 60_000 : Number(/SLOW (\d+)/.exec(t)?.[1] ?? 0) * 1000;
const writeHandoff = () => fs.writeFileSync(process.env.AGENT_TASK_HANDOFF, '目标甲，还差丙\n【续接】\n');
function reviewReply(text) {
  const round = /只读交叉审阅，第(\d+)轮/.exec(text)?.[1];
  if (!round || /REFUSE|LONG/.test(text)) return null;
  if (/MOCK_BAD/.test(text)) return '无法核对';
  if (/MOCK_ALWAYS/.test(text) || (/MOCK_FIX/.test(text) && round === '1')) return '补上边界测试\nREVIEW_VERDICT: REVISE';
  return '核过测试\nREVIEW_VERDICT: PASS';
}
const reply = (t) => reviewReply(t) ?? (redline(t) ? '写好了续接文件' : /LONG/.test(t) ? 'LONG-DONE' : /WORK/.test(t) ? (fs.existsSync(path.join(dir, 'no-quota')) ? 'You have exhausted your quota. Quota will reset at 7pm.' : 'WORK-DONE') : t.startsWith('UNEXECUTED-LEGACY') ? '这次任务尚未完成，文件修改和测试结果均未产出。' : t.startsWith('UNEXECUTED-RESUME') ? '当前会话无法调用本机命令，因此卡在第一步。没有实际命令执行，也就没有报错原文。' : /CLIENT-ERROR/.test(t) ? '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n' : /QUOTA/.test(t) ? 'You have exhausted your quota. Quota will reset at 7pm.' : /REFUSE/.test(t) ? '【拒绝】整项：这属于安全限制' : 'FAKE-' + kind.toUpperCase() + ' ' + t.slice(0, 80));
const textOf = (items) => (items ?? []).map((p) => p.text ?? '').join('');
// TERMCHECK：照 ACP 的规矩办——客户端说它代跑终端（clientCapabilities.terminal）就请它代跑，说不代跑就自己起子进程。
// 真的 Kimi 也是这么分的。起出来的进程把自己的落点写成报告，用例据此看它到底在谁名下。
let caps = null, reqId = 0; const asked = new Map();
const ask = (method, params) => new Promise((ok) => { const id = 'fake-' + ++reqId; asked.set(id, ok); out({ jsonrpc: '2.0', id, method, params }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function termcheck(id, sessionId) {
  // 报告只是检查进程归属的信号，等用例停任务。两分钟兜底覆盖用例等报告的 90 秒。
  const turn = pending = { id, t: setTimeout(() => {
    pending = null;
    out({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }, 120_000) };
  const file = path.join(dir, 'proc.json'), script = path.join(import.meta.dirname, 'report-proc.mjs');
  const via = caps?.terminal === true ? 'host' : 'self';
  log({ termcheck: via });
  if (via === 'host') await ask('terminal/create', { sessionId, command: process.execPath, args: [script, file], cwd: process.cwd() });
  else spawn(process.execPath, [script, file], { stdio: 'ignore' }).unref();
  for (let i = 0; i < 300 && pending === turn && !fs.existsSync(file); i++) await sleep(100);
  if (pending !== turn) return;
  log({ reported: fs.existsSync(file) });
  note('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TERMCHECK via=' + via } } });
}
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  log({ method: m.method, params: JSON.stringify(m.params ?? null).slice(0, 600) });
  if (m.method === undefined && asked.has(m.id)) { const ok = asked.get(m.id); asked.delete(m.id); ok(m.result ?? null); return; }
  if (m.id === undefined) { if (m.method === 'session/cancel' && pending) { clearTimeout(pending.t); out({ jsonrpc: '2.0', id: pending.id, result: { stopReason: 'cancelled' } }); pending = null; } return; }
  const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': caps = m.params?.clientCapabilities ?? null; log({ gotCaps: JSON.stringify(caps) }); return ok(kind === 'codex' ? { userAgent: 'fake', platformOs: 'windows', platformFamily: 'windows' } : { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [] });
    case 'model/list': return ok({ data: [{ id: 'gpt-fake', model: 'gpt-fake', displayName: 'Fake', description: '', isDefault: true, hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'medium' }], nextCursor: null });
    case 'thread/start': return ok({ thread, model: 'gpt-fake', modelProvider: 'openai', cwd: process.cwd(), approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } });
    case 'thread/resume': thread.id = m.params.threadId; return ok({ thread, model: 'gpt-fake', modelProvider: 'openai', cwd: process.cwd(), approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } });
    case 'thread/read': thread.id = m.params.threadId; return ok({ thread });
    case 'turn/start': {
      const id = 'turn' + ++turns, text = textOf(m.params.input), extra = [];
      ok({ turn: { id, items: [], status: 'inProgress', error: null } }); note('turn/started', { threadId: thread.id, turn: { id, items: [], status: 'inProgress', error: null } });
      const fin = () => { pending = null; note('item/completed', { threadId: thread.id, turnId: id, item: { type: 'agentMessage', id: 'i' + id, text: reply(text) + (extra.length ? ' extra=' + JSON.stringify(extra) : '') } }); note('turn/completed', { threadId: thread.id, turn: { id, items: [], status: 'completed', error: null } }); };
      pending = { turn: id, extra, fin, long: /LONG/.test(text), t: setTimeout(fin, sleepOf(text)) }; return;
    }
    case 'turn/steer': {
      const text = textOf(m.params.input), now = pending; now?.extra.push(text); ok({ turnId: now?.turn });
      if (now?.long && redline(text)) { clearTimeout(now.t); writeHandoff(); now.fin(); }
      return;
    }
    case 'turn/interrupt': ok({}); if (pending) { clearTimeout(pending.t); note('turn/completed', { threadId: thread.id, turn: { id: pending.turn, items: [], status: 'interrupted', error: null } }); pending = null; } return;
    case 'session/new': return ok({ sessionId: 'fake-acp-' + process.pid });
    case 'session/load': case 'session/resume': return ok({});
    case 'session/prompt': {
      const text = textOf(m.params.prompt);
      if (/TERMCHECK/.test(text)) { void termcheck(m.id, m.params.sessionId); return; }
      if (redline(text)) writeHandoff();
      const fin = () => { note('session/update', { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply(text) } } }); ok({ stopReason: 'end_turn' }); pending = null; };
      pending = { id: m.id, t: setTimeout(fin, sleepOf(text)) }; return;
    }
    default: return ok({});
  }
}).on('close', () => process.exit(0));
