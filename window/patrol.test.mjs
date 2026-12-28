// 窗口巡查：假 Herdr、假会话记录、临时目录。不连真的 Herdr，不发任何真消息。
import './test/guarded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as registry from './bin/agents-registry.mjs';
import { relayStatus, startRelayWorker } from '../scheduler/lib/relay-worker.mjs';
import { relaySettings } from '../src/dispatch-board.mjs';
import { relayService } from './lib/relay-launch.mjs';
import { inspectRelay, contextText, failure, namingText, openStore, patrol, quotaBack, resumeText } from './patrol.mjs';
import { projectOf, titledName } from './lib/session-title.mjs';
import { herdrCall } from './bin/window-identity.mjs';
import titleSignal from './bin/window-title-signal.cjs';
import { createHash } from 'node:crypto';
import { compare, format } from './lib/patrol-compare.mjs';
import { lastEvent } from './lib/patrol-records.mjs';
import { hookStateFile, recordUsage } from '../scheduler/lib/context.mjs';
import { createTemporaryWindows } from './bin/temporary-windows.mjs';
import { temporaryCloser } from './bin/dispatch-manual.mjs';
import { createNotices } from './lib/notices.mjs';
import { createHandoffLinks } from './skills/handoff/scripts/handoff-links.mjs';
import { compactLine } from './lib/compact-line.mjs';

import {agyScreen,kimiBusy,codexScreen} from './test/queue-screens.mjs';
const CLIENTS = ['claude', 'codex', 'kimi', 'agy'];
const T0 = Date.parse('2026-12-22T10:00:00Z');
const iso = (t) => new Date(t).toISOString();
let serial = 0;
const newSid = () => `0a1b2c3d-0000-4000-8000-${String(++serial).padStart(12, '0')}`;

// ---- 各家会话记录的最小样子 ----
const varint = (v) => { const out = []; do { out.push((v % 128) | (v > 127 ? 128 : 0)); v = Math.floor(v / 128); } while (v); return Buffer.from(out); };
const num = (f, v) => Buffer.concat([varint(f * 8), varint(v)]);
const msg = (f, ...parts) => { const b = Buffer.concat(parts.map((p) => Buffer.from(p))); return Buffer.concat([varint(f * 8 + 2), varint(b.length), b]); };
const put = (file, ...rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join('')); };

const FILES = {
  claude: (home, sid) => path.join(home, 'projects', 'fake', sid + '.jsonl'),
  codex: (home, sid) => path.join(home, 'sessions', '2026', '12', '22', `rollout-2026-12-22T00-00-00-${sid}.jsonl`),
  kimi: (home, sid) => path.join(home, 'sessions', 'wd', sid, 'agents', 'main', 'wire.jsonl'),
  agy: (home, sid) => path.join(home, 'antigravity-cli', 'conversations', sid + '.db'),
};
function agyDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
  return db;
}
function agyStep(file, { type, at, transport }) {
  const db = agyDb(file);
  const metadata = msg(1, num(1, Math.floor(at / 1000)));
  const payload = transport ? msg(24, msg(3, ...transport)) : Buffer.alloc(0);
  db.prepare('INSERT INTO steps(step_type, status, metadata, step_payload) VALUES(?, 3, ?, ?)').run(type, metadata, payload);
  db.close();
}
// 每家：usage 写一次用量；done 正常做完；quota 额度用完；transport 掉线；user 用户打断；typed 用户又发了话
const RECORD = {
  claude: {
    usage: (f, sid, used) => put(f, { type: 'assistant', sessionId: sid, isSidechain: false, uuid: newSid(), timestamp: iso(T0 - 600_000), message: { role: 'assistant', stop_reason: 'end_turn', usage: { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: used - 1002, output_tokens: 1 } } }),
    done: () => {},
    quota: (f, sid, at, resetsAt) => put(f, { type: 'assistant', sessionId: sid, isSidechain: false, uuid: newSid(), timestamp: iso(at), isApiErrorMessage: true, error: 'rate_limit', apiError: 'usage_limit_reached', apiErrorStatus: 429, quotaLimits: { status: 'rejected', resetsAt: resetsAt / 1000 }, message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [] } }, { type: 'system', subtype: 'turn_duration', sessionId: sid, isSidechain: false }, { type: 'last-prompt', sessionId: sid }),
    transport: (f, sid, at) => put(f, { type: 'assistant', sessionId: sid, isSidechain: false, uuid: newSid(), timestamp: iso(at), isApiErrorMessage: true, error: 'server_error', apiError: 'connection_failed', message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [] } }),
    user: (f, sid, at) => put(f, { type: 'user', sessionId: sid, isSidechain: false, timestamp: iso(at), message: { role: 'user', content: '[Request interrupted by user]' } }),
  },
  codex: {
    usage: (f, sid, used) => put(f, { type: 'session_meta', payload: { id: sid } }, { type: 'turn_context', payload: { model: 'gpt-fake', effort: 'medium' } },
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: used }, model_context_window: 1_000_000 } } }),
    done: (f, sid, at) => put(f, { type: 'event_msg', timestamp: iso(at), payload: { type: 'task_complete', turn_id: 't1', root_turn_id: 't1', last_agent_message: 'x' } }),
    quota: (f, sid, at) => { const turn = newSid(); put(f, { type: 'event_msg', timestamp: iso(at), payload: { type: 'task_complete', turn_id: turn, root_turn_id: turn, error: { codex_error_info: 'usage_limit_exceeded' } } }, { type: 'event_msg', payload: { type: 'token_count', info: null } }); },
    transport: (f, sid, at) => { const turn = newSid(); put(f, { type: 'event_msg', timestamp: iso(at), payload: { type: 'task_complete', turn_id: turn, root_turn_id: turn, error: { codex_error_info: 'response_stream_disconnected' } } }); },
    user: (f, sid, at) => put(f, { type: 'event_msg', timestamp: iso(at), payload: { type: 'turn_aborted', turn_id: 't2' } }),
  },
  kimi: {
    usage: (f, sid, used) => put(f, { type: 'usage.record', agentId: 'main', usage: { inputOther: 400, output: 100, inputCacheRead: used - 500, inputCacheCreation: 0 } }),
    done: (f, sid, at) => put(f, { type: 'turn.ended', agentId: 'main', turnId: 1, reason: 'completed', time: at }, { type: 'prompt.completed', reason: 'completed', time: at }),
    quota: (f, sid, at) => put(f, { type: 'turn.ended', agentId: 'main', turnId: 2, reason: 'failed', time: at, error: { code: 'provider.api_error', name: 'APIProviderQuotaExhaustedError' } }, { type: 'prompt.completed', reason: 'failed', time: at }),
    transport: (f, sid, at) => put(f, { type: 'turn.ended', agentId: 'main', turnId: 3, reason: 'failed', time: at, error: { code: 'provider.api_error', name: 'APIConnectionError' } }, { type: 'prompt.completed', reason: 'failed', time: at }),
    user: (f, sid, at) => put(f, { type: 'turn.cancel', agentId: 'main', time: at }, { type: 'turn.ended', agentId: 'main', turnId: 4, reason: 'cancelled', time: at }),
  },
  agy: {
    usage: (f, sid, used) => { const db = agyDb(f); db.prepare('INSERT INTO gen_metadata(data) VALUES(?)').run(Buffer.concat([msg(1, msg(4, num(2, 1000), num(5, used - 1000))), msg(3, msg(13, msg(2, num(22, 1_048_576))))])); db.close(); },
    done: (f, sid, at) => agyStep(f, { type: 15, at }),
    // 用 Claude 型号撞的额度：派活换号那套不认，巡查要认
    quota: (f, sid, at, resetsAt) => agyStep(f, { type: 17, at, transport: [msg(5, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ reason: 'QUOTA_EXHAUSTED', metadata: { model: 'claude-fake', quotaResetTimeStamp: iso(resetsAt) } }] } })), num(7, 429)] }),
    transport: (f, sid, at) => agyStep(f, { type: 17, at, transport: [msg(2, 'API error (attempt 3): stream reading error: unexpected EOF')] }),
    user: (f, sid, at) => agyStep(f, { type: 14, at }),
  },
};

// 额度接力只替换看板和开窗两端，中间走正式巡查、会话、台账和状态记录。
function relayWorld(t) {
  const w = world(t), p = w.add('claude');
  p.usage(500);
  put(p.file, { type: 'user', sessionId: p.sid, message: { role: 'user', content: '帮我接着查' } });
  w.sending = true;
  const target = { client: 'codex', account: 'next', model: 'model', effort: 'high' };
  const opens = [], tasks = [{ id: 'job', name: '查进度', account: 'a', status: { code: 'running', label: '在跑' } }];
  const relay = {
    maxAge: 86400000, staleMs: 1800000, policy: () => ({ on: true, startBelow: 5, waitMinutes: 30 }),
    snapshot: () => ({ tasks, unread: [{ task: 'job', summary: '有新消息' }], options: [{ ...target,
      quota: { state: 'ok', windows: [{ state: 'known', remainingPercent: 90 }], observedAt: w.now } }] }),
    capture: window => ({ file: w.panes.find(item => item.sid === window.sessionId).file }), files: () => ['交接.md'], git: () => 'git-state',
    pick: () => ({ list: [target], skipped: [] }), launch: args => { opens.push(args); return true; },
  };
  const reading = (remainingPercent, resetsAt = T0 + 3600000) => {
    w.rows['a-claude'] = { status: 'ok', observedAt: w.now, windows: [{ key: 'week', state: 'known', remainingPercent, resetsAt }] };
  };
  return { w, p, relay, opens, tasks, reading, run: () => w.run({ relay }) };
}
test('额度接力：没有看板也取共用设置，显式开关优先', t => {
  const w = world(t);
  const board = path.join(w.root, 'board.json');
  const policy = () => relayService({ board, quotaStaleMinutes: 30 }, 86400000).policy('w', w.now);
  assert.deepEqual(policy(), relaySettings({ board: null, parent: 'w', now: w.now }));
  for (const on of [false, true]) {
    fs.writeFileSync(board, JSON.stringify({ version: 1, global: { relay: { on, startBelow: 8, waitMinutes: 10 } } }));
    assert.deepEqual(policy(), { on, startBelow: 8, waitMinutes: 10 });
  }
});
test('额度接力：预警同周期一次，审批、草稿、空闲收齐、按停、掉线、读数过旧不发', async t => {
  const { p, w, reading, run, tasks } = relayWorld(t);
  reading(5); await run();
  reading(3); w.rows['a-claude'].observedAt -= 1800001; await run();
  reading(3, T0 + 10 * 60000); await run();
  reading(3); p.status = 'blocked'; await run();
  p.status = 'idle'; p.screen = DRAFT.claude; await run();
  p.screen = SCREEN.claude; const task = tasks.pop(); await run();
  tasks.push(task); p.user(T0); await run();
  p.transport(T0); await run();
  assert.equal(w.sent.length, 0);
  p.usage(500); await run(); reading(2, T0 + 3601000); await run();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /额度接力.*--account next/);
  assert.equal(w.notices.list().length, 1);
});
test('额度接力：重启前先占位，续窗接手前同时恢复也不向旧窗发继续，开窗失败也不盲目重发', async t => {
  for (const ok of [true, false]) {
    const { w, p, reading, run, opens, relay } = relayWorld(t);
    relay.launch = args => { opens.push(args); if (ok) w.deps.links.busy = () => true; };
    reading(0); p.quota(T0, T0 + 3600000);
    await run(); await run();
    assert.equal(opens.length, 1, JSON.stringify(w.log()));
    assert.match(opens[0].body, /帮我接着查.*git-state.*查进度.*有新消息.*交接.md/s);
    w.now += 3700000; reading(90, w.now + 3600000);
    await run();
    assert.equal(w.sent.length, ok ? 0 : 1);
    assert.equal(w.closed.length, 0);
    assert.equal(w.notices.list().length, 1);
    assert.doesNotMatch(JSON.stringify(w.log()), /帮我接着查|交接.md|项目·干活/);
  }
});
test('额度接力：没有人可接先通知，别人恢复就换，原账号即将重置时沿用续跑', async t => {
  const { p, w, reading, run, relay, opens } = relayWorld(t);
  reading(0); p.quota(T0, T0 + 3600000);
  const pick = relay.pick; relay.pick = () => ({ list: [], skipped: [] });
  await run(); assert.match(w.notices.list()[0].text, /a-claude.*恢复/);
  relay.pick = pick; await run(); assert.equal(opens.length, 1);
  const b = relayWorld(t);
  b.reading(0, T0 + 60000); b.p.quota(T0, T0 + 60000); await b.run();
  b.w.now += 130000; b.reading(90); await b.run();
  assert.equal(b.opens.length, 0); assert.match(b.w.sent[0].text, /自动续跑/);
});
test('额度接力：前两任在同周期内都不回选，原设置和交接路径能一路找到', async t => {
  const { w, p, reading, relay, run, opens } = relayWorld(t);
  const here = { paneId: p.pane, tabId: p.tab, workspaceId: 'w1', terminalId: 'term-' + p.pane, client: p.client, sessionId: p.sid };
  const first = { ...here, paneId: 'w1:p5', sessionId: newSid() };
  const second = { ...here, paneId: 'w1:p6', sessionId: newSid() };
  w.links = [{ from: first, to: second, handoff: '最初交接.md', closes: true }, { from: second, to: here, handoff: '前一次交接.md', closes: true }];
  const sessions = {};
  for (const [index, prev] of [first,second].entries()) sessions['claude/' + prev.sessionId] = { seen: w.now, relay: { account: 'prev-' + index, reset: w.now + 100000 } };
  openStore(path.join(w.root,'patrol')).write({ sessions });
  const pick = relay.pick;
  relay.pick = args => {
    assert.deepEqual(args.parent, [p.sid, second.sessionId, first.sessionId]);
    assert.deepEqual(args.exclude, ['a-claude','prev-1','prev-0']);
    return pick(args);
  };
  reading(0); p.quota(T0, T0 + 3600000);
  await run();
  assert.match(opens[0].body, /前一次交接.md.*最初交接.md/s);
});
test('额度接力：代写时旧窗收到新一轮，不能继续分屏', async t => {
  const { p, relay, run, opens, reading } = relayWorld(t);
  reading(0); p.quota(T0, T0 + 3600000);
  relay.git = () => { put(p.file, { type: 'user', sessionId: p.sid, message: { role: 'user', content: '先停一下' } }); return 'main'; };
  await run();
  assert.equal(opens.length, 0);
});
async function fakeOpening(t, x, ok = false) {
  const dir = x.w.deps.dir, file = path.join(x.w.root, 'fake-open.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';
    const { ok } = JSON.parse(fs.readFileSync(0,'utf8'));
    process.exitCode = ok ? 0 : 1;`);
  x.relay.launch = args => {
    x.opens.push(args);
    const success = typeof ok === 'function' ? ok(args) : ok;
    startRelayWorker(dir, { id: args.id, sentAt: Date.now(), args: [], env: {}, proof: { ok: success } }, { script: file, timeout: 10000 });
  };
  return async () => {
    const until = Date.now() + 15000, job = x.opens.at(-1);
    while (!['offered','failed'].includes(relayStatus(dir, job.id)?.phase) && Date.now() < until)
      await new Promise(r => setTimeout(r, 30));
    const success = typeof ok === 'function' ? ok(job) : ok;
    assert.equal(relayStatus(dir, job.id)?.phase, success ? 'offered' : 'failed');
  };
}

async function offeredRelay(t) {
  const x = relayWorld(t), { w, p, reading, run, opens } = x;
  const done = await fakeOpening(t, x, true);
  reading(0); p.quota(T0, T0 + 3600000);
  await run(); await done();
  const { id, window: from } = opens[0];
  const to = { ...from, client: 'codex', paneId: 'w1:p9', sessionId: newSid(), terminalId: 'term-next' };
  const links = createHandoffLinks(path.join(w.root, 'links'));
  w.deps.links = links;
  const state = () => openStore(w.deps.dir).read().sessions['claude/' + p.sid]?.relay;
  const notice = w.notices.list()[0];
  assert.match(notice.text, /正在开续窗/);
  assert.equal(notice.visible, false);
  return { ...x, id, link: { from, to, role: 'main', closes: true }, links, state, notice };
}

test('额度接力：重启后两窗都已关，按归档登记更新原告知并清理，事件三天后过期', async t => {
  const { w, run, id, link, links, state, notice } = await offeredRelay(t);
  links.save(link);
  links.claim({ ...link.from, sessionId: newSid() });
  w.panes.length = 0;
  w.deps.links = createHandoffLinks(links.root);
  w.sending = false;
  await run();
  assert.deepEqual(w.notices.list(), [notice]);
  assert.equal(state().opening, id);
  assert.equal(relayStatus(w.deps.dir, id).phase, 'offered');
  w.sending = true; w.now += 60000;
  await run();
  const [updated] = w.notices.list();
  assert.equal(updated.id, notice.id);
  assert.equal(updated.name, notice.name);
  assert.equal(updated.visible, false);
  assert.match(updated.text, /已从 a-claude 交给 next 接着做/);
  assert.equal(relayStatus(w.deps.dir, id), null);
  assert.equal(state().opening, undefined);
  assert.equal(state().before, undefined);
  assert.equal(state().account, 'a-claude');
  assert.equal(state().reset, T0 + 3600000);
  w.now += 3 * 86400000 - 1;
  await run();
  assert.deepEqual(w.notices.list(), [updated]);
  w.now += 2;
  await run();
  assert.deepEqual(w.notices.list(), []);
  assert.equal(w.log().filter(row => row.result === 'accepted').length, 1);
});

test('额度接力：旧窗消失，待接请求和同面板其他会话都不算接手，提醒一次，补登记后能收', async t => {
  const { w, run, id, link, links, state, notice } = await offeredRelay(t);
  w.panes.length = 0;
  links.save({ ...link, from: { ...link.from, sessionId: newSid() } });
  links.claim(link.from);
  links.offer(link);
  await run();
  const [missing] = w.notices.list();
  assert.equal(missing.id, notice.id);
  assert.equal(missing.visible, true);
  assert.match(missing.text, /没查到.*接手登记.*请核对/);
  w.now += 9 * 86400000;
  await run();
  assert.equal(w.log().filter(row => row.result === 'missing').length, 1);
  assert.equal(state().opening, id);
  assert.equal(relayStatus(w.deps.dir, id).phase, 'offered');
  links.save(link);
  await run();
  assert.match(w.notices.list()[0].text, /已从 a-claude 交给 next 接着做/);
  assert.equal(relayStatus(w.deps.dir, id), null);
});

test('额度接力：接手后旧窗还在，照样收尾，原账号恢复也不再叫醒旧窗', async t => {
  const { w, run, id, link, links, reading, opens } = await offeredRelay(t);
  links.save(link);
  w.now += 3700000; reading(90, w.now + 3600000);
  await run();
  assert.match(w.notices.list()[0].text, /已从 a-claude 交给 next 接着做/);
  assert.equal(relayStatus(w.deps.dir, id), null);
  assert.equal(opens.length, 1);
  assert.equal(w.sent.length, 0);
});

test('主窗分档优先匹配完整型号，Claude 未命中才按派活简称查，未知型号按难', t => {
  const w = world(t), board = path.join(w.root, 'board.json');
  const tiers = { fast: '^haiku$', daily: '^(?:sonnet|claude-opus-5)$', hard: '^opus$' };
  const settings = { board, modelTiers: { claude: tiers, codex: tiers } };
  const difficulty = (model, client = 'claude') =>
    relayService(settings, 10000, () => ({ model })).difficulty({ client, sessionId: newSid() });
  assert.equal(difficulty('claude-haiku-4-5-20251001'), 'easy');
  assert.equal(difficulty('claude-sonnet-4-6'), 'normal');
  assert.equal(difficulty('claude-opus-5-6'), 'hard');
  assert.equal(difficulty('claude-opus-5'), 'normal');
  assert.equal(difficulty('claude-unknown-5'), 'hard');
  assert.equal(difficulty('claude-haiku-4-5', 'codex'), 'hard');
});

test('主窗按自己的型号走其余道，手下的简单前端任务不降主窗的档', async t => {
  for (const [model, expected] of [['small','easy'],['normal','normal'],['large','hard'],['unknown','hard']]) {
    const { p, tasks, relay, run, reading, opens } = relayWorld(t);
    tasks[0].category = 'ui'; tasks[0].difficulty = 'easy';
    const settings = { modelTiers: { claude: { fast: '^small$', daily: '^normal$', hard: '^large$' } } };
    relay.difficulty = w => relayService(settings, 10000, () => ({ model })).difficulty(w);
    const pick = relay.pick, calls = [];
    relay.pick = args => { calls.push([args.category,args.difficulty]); return pick(args); };
    p.quota(T0,T0+3600000); reading(0); await run();
    assert.deepEqual(calls, [['other',expected]]); assert.equal(opens.length, 1);
  }
});
test('四窗同时用完，一遍只开一个；已存在的续窗既不重开也不自动继续', async t => {
  const x = relayWorld(t), { w,p,run,reading,opens } = x;
  const done = await fakeOpening(t, x, true);
  for (const pane of [p,w.add('claude'),w.add('claude'),w.add('claude')]) {
    pane.usage(2000);
    pane.quota(T0, T0 + 3600000);
  }
  reading(0);
  const busy = new Set();
  w.deps.links.busy = pane => busy.has(pane);
  for (let i = 1; i <= 4; i++) {
    await run(); assert.equal(opens.length, i, JSON.stringify(w.log()));
    await done();
    busy.add(opens.at(-1).window.paneId);
  }
  assert.equal(busy.size, 4);
  w.now += 3700000; reading(90, w.now + 3600000);
  await run(); assert.equal(w.sent.length + w.closed.length, 0);
});

for (const succeeds of [true, false]) test('真实子进程开窗失败：换第二个，' + (succeeds ? '第二个在时原号恢复也不继续' : '都没开成等原号，恢复只继续一次'), async t => {
  const x = relayWorld(t), { w,p,run,reading,opens,relay } = x;
  const done = await fakeOpening(t, x, a => succeeds && a.target.account === 'second');
  const snapshot = relay.snapshot, second = { client: 'kimi', account: 'second', model: 'daily' };
  relay.snapshot = () => { const data = snapshot(); data.options.push({ ...data.options[0], ...second }); return data; };
  const pick = relay.pick;
  relay.pick = () => ({ list: [...pick().list,second], skipped: [] });
  reading(0); p.quota(T0, T0 + 3600000);
  await run(); await done();
  await run(); await done();
  if (succeeds) w.deps.links.busy = () => true;
  await run(); await run();
  assert.deepEqual(opens.map(o => o.target.account), ['next','second']);
  if (!succeeds) assert.ok(w.notices.list().some(n => n.text.includes('两个候选')));
  w.now += 3700000; reading(90, w.now + 3600000);
  await run(); await run();
  assert.equal(w.sent.length,succeeds ? 0 : 1);
  if (!succeeds) assert.match(w.sent[0].text,/自动续跑/);
});
test('巡查中断后没有结果，面板不明先保留；查清不存在才放开', async t => {
  const { w,p,reading,run,opens } = relayWorld(t);
  p.quota(T0,T0 + 3600000); reading(0);
  await run(); w.now += 3700000; reading(90,w.now+3600000);
  w.hang = ([group,verb]) => group === 'pane' && verb === 'list';
  await run(); assert.equal(w.sent.length,0); assert.match(w.notices.list()[0].text,/核不准/);
  assert.equal(w.notices.list()[0].visible, true);
  w.hang = null;
  const extra = w.add('codex'); extra.tab = p.tab;
  await run(); assert.equal(w.sent.length,0);
  w.panes.pop(); await run();
  assert.equal(w.sent.length,1); assert.equal(opens.length,1);
});

test('额度接力：预览不落盘，模拟只准开窗时标为临时且已空闲的窗口', async t => {
  const { p, w, relay, opens, reading } = relayWorld(t);
  p.usage(500); reading(80);
  const inspect = simulate => inspectRelay({ ...w.deps, relay }, p.sid, simulate);
  assert.match((await inspect(false)).body, /帮我接着查/);
  assert.equal(fs.existsSync(path.join(w.root, 'patrol')), false);
  await assert.rejects(inspect(true), /临时/);
  w.markTemporary(p);
  p.status = 'working'; await inspect(true); assert.equal(opens.length, 0);
  p.status = 'idle'; await inspect(true); await inspect(true);
  assert.equal(opens.length, 1);
});

const SCREEN = { claude: '❯\n────────', codex: '›', kimi: '│ >  │', agy: '>' };
const DRAFT = { claude: '❯ 打了一半\n────────', codex: '› 打了一半', kimi: '│ > 打了一半 │', agy: '> 打了一半' };

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patrol-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const homes = Object.fromEntries(CLIENTS.map((c) => [c, path.join(root, 'home', c)]));
  const data = {
    schema: 1,
    clients: CLIENTS.map((id) => ({ id, label: id, capabilities: {} })),
    accounts: CLIENTS.map((id) => ({ id: 'a-' + id, client: id, label: id, home: homes[id], env: {}, args: [], route: 'direct', dispatch: 'auto' })),
  };
  const panes = [], sent = [], popups = [], renames = [], shown = [], prompts = [], calls = [];
  const w = {
    root, data, homes, panes, sent, popups, renames, shown, prompts, calls, hang: null, submitted: false, now: T0, sending: false, off: [], links: [], registrations: {}, rows: {}, ready: true, result: { how: 'woke', detail: '主窗已收到' },
    add(client, { status = 'idle', label = '项目·干活', sid = newSid() } = {}) {
      const n = panes.length + 1, p = { client, sid, pane: `w1:p${n}`, tab: `w1:t${n}`, label, status, screen: SCREEN[client], seq: 1, panesInTab: 1 };
      p.file = FILES[client](homes[client], sid ?? 'none');
      p.usage = (used) => RECORD[client].usage(p.file, sid, used);
      for (const what of ['done', 'quota', 'transport', 'user']) p[what] = (...args) => RECORD[client][what](p.file, sid, ...args);
      panes.push(p);
      return p;
    },
    hookFile: (p) => hookStateFile({ client: p.client, home: homes[p.client], sessionId: p.sid, data, registry }),
    hookOn(client) {
      const file = path.join(homes[client], { claude: 'settings.json', codex: 'hooks.json', kimi: 'config.toml', agy: 'config/hooks.json' }[client]);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'codex-context-watch.mjs context-watch.mjs');
    },
    log: () => fs.readFileSync(path.join(root, 'patrol', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    run: (extra = {}) => patrol({ ...deps, ...extra }),
  };
  w.temporary = createTemporaryWindows(path.join(root, 'temporary'));
  // 开它的主窗这里故意不在窗口清单里
  w.markTemporary = (p) => w.temporary.write({ task: path.join(root, '任务.md'),
    window: { paneId: p.pane, tabId: p.tab, workspaceId: 'w1', terminalId: 'term-' + p.pane, client: p.client, sessionId: p.sid },
    owner: { paneId: 'w1:p99', tabId: 'w1:t99', workspaceId: 'w1', terminalId: 'term-gone', client: 'claude', sessionId: newSid() } });
  w.notices = createNotices({ root: path.join(root, 'notices'), now: () => w.now });
  w.closed = [];
  w.workloads = [];
  const agentOf = (p) => ({ pane_id: p.pane, tab_id: p.tab, workspace_id: 'w1', terminal_id: 'term-' + p.pane, agent: p.client, agent_status: p.status, focused: p.focused === true, interactive_ready: true, state_change_seq: p.seq, completion_seq: p.status === 'working' ? undefined : p.seq, cwd: 'X:/fake/project',
    ...(p.sid && { agent_session: { agent: p.client, kind: 'id', source: registry.client(p.client).capabilities.herdrSource, value: p.sid } }) });
  const herdr = (...args) => {
    const [group, verb, id, value] = args;
    calls.push(args.join(' '));
    if (w.hang?.(args)) throw Object.assign(new Error('Herdr 不回应，这句不该进记录'), { herdr: { timeout: true, exit: null } });
    if (group === 'tab' && verb === 'list') return { result: { tabs: panes.map((p) => ({ tab_id: p.tab, workspace_id: 'w1', label: p.label })) } };
    if (group === 'agent' && verb === 'prompt') { prompts.push([id, value]); return { result: {} }; }
    if (group === 'pane' && verb === 'list') return { result: { panes: panes.map(agentOf) } };
    if (group === 'agent' && verb === 'list') return { result: { agents: panes.map(agentOf) } };
    if (group === 'agent' && verb === 'get') { const p = panes.find((x) => x.pane === id); return { result: { agent: agentOf(p.swapped ? { ...p, sid: p.swapped } : p) } }; }
    if (group === 'tab' && verb === 'get') { const p = panes.find((x) => x.tab === id); if (p.broken) throw new Error('Herdr tab get failed'); return { result: { tab: { tab_id: p.tab, workspace_id: 'w1', label: p.label, number: 7, pane_count: p.panesInTab } } }; }
    if (group === 'tab' && verb === 'rename') { renames.push([id, value]); panes.find((x) => x.tab === id).label = value; return { result: {} }; }
    throw new Error('假 Herdr 不认识 ' + args.join(' '));
  };
  const deps = {
    dir: path.join(root, 'patrol'), sending: () => w.sending, now: () => w.now, graceMs: 60_000, home: path.join(root, 'user'), projects: 'X:/fake',
    herdr, screen: (pane) => panes.find((p) => p.pane === pane).screen, registry, data, usage: recordUsage,
    links: { find: () => w.links }, registration: (pane) => w.registrations[pane] ?? null, submitted: () => w.submitted,
    claim: (signature) => titleSignal.claimSubmit(signature, { AI_WINDOW_TITLE_CACHE: path.join(root, 'titles') }),
    temporary: w.temporary, notices: w.notices, compactLine: () => w.compactAt ?? null,
    close: (window, options) => temporaryCloser({
      temporary: w.temporary, screen: (pane) => panes.find((p) => p.pane === pane).screen, sleep: async () => {},
      tree: () => ({ roots: [1], workloads: w.workloads }), sample: () => ({ id: 'done', ended: true }), background: { count: () => 0 },
      store: { tasks: () => [] },
      herdr: (group, verb, id) => {
        const p = panes.find((x) => x.pane === id);
        if (!p) throw Object.assign(new Error('gone'), { code: 'pane_not_found' });
        if (verb === 'close') { w.closed.push(id); panes.splice(panes.indexOf(p), 1); return { result: {} }; }
        return { result: { [group]: agentOf(p) } };
      },
    })(window, options),
    quota: () => w.rows, lineReady: async () => w.ready,
    enabled: (name, client) => !w.off.includes(`${name}/${client}`),
    bands: { HANDOFF_TRIGGER: '挑时机交接。', HANDOFF_DEFAULT: '沿用原账号。' },
    deliver: async (args, extra) => { sent.push(args); if (w.result instanceof Error) throw w.result; if (w.result.how !== 'woke') extra.show('AI 后台任务', args.text); return w.result; },
    popup: async (args) => { popups.push(args); return true; },
    show: (title, body) => { shown.push([title, body]); return true; },
  };
  w.deps = deps;
  return w;
}
const to = (w, p) => w.sent.filter((s) => s.sessionId === p.sid);

test('缺省只记录：四家到线只记「本来会提醒」，不发消息、不改标签、不碰钩子记录', async (t) => {
  const w = world(t);
  const all = CLIENTS.map((c) => { const p = w.add(c, { label: '' }); p.usage(470_000); p.done(T0 - 600_000); return p; });
  w.add('claude').usage(100_000);
  await w.run();
  w.now += 120_000;
  const counts = await w.run();
  assert.deepEqual([w.sent, w.popups, w.renames], [[], [], []]);
  assert.equal(counts.sent, 0);
  for (const p of all) {
    assert.equal(fs.existsSync(w.hookFile(p)), false, p.client + ' 钩子记录没动');
    const rows = w.log().filter((r) => r.session === p.sid);
    assert.equal(rows.filter((r) => r.kind === 'context').length, 1, p.client + ' 越线记一次');
    assert.equal(rows.filter((r) => r.kind === 'would' && r.what === 'context').length, 1, p.client);
    assert.equal(rows.filter((r) => r.kind === 'would' && r.what === 'rename').length, 1, p.client);
  }
  const text = fs.readFileSync(path.join(w.root, 'patrol', 'events.jsonl'), 'utf8');
  assert.doesNotMatch(text, /干活|打了一半|挑时机|X:\/fake/, '记录里没有标题、正文、目录');
});

test('打开发送：四家各提醒一次，文案按客户端；没装钩子时不认也不写钩子记录；压缩后回落再越线会再提醒', async (t) => {
  const w = world(t);
  w.sending = true;
  const all = CLIENTS.map((c) => { const p = w.add(c); p.usage(470_000); return p; });
  // 撤钩子前留下的记录：不能挡住提醒
  const stale = JSON.stringify({ bucket: 3, ctx: 620_000, policy: 'always-v1' });
  fs.mkdirSync(path.dirname(w.hookFile(all[0])), { recursive: true });
  fs.writeFileSync(w.hookFile(all[0]), stale);
  await w.run(); await w.run();
  for (const p of all) {
    assert.equal(to(w, p).length, 1, p.client);
    assert.equal(to(w, p)[0].text, contextText(p.client, recordUsage({ client: p.client, home: w.homes[p.client], sessionId: p.sid, registry }), { HANDOFF_TRIGGER: '挑时机交接。', HANDOFF_DEFAULT: '沿用原账号。' }));
    if (p !== all[0]) assert.equal(fs.existsSync(w.hookFile(p)), false, p.client);
  }
  assert.equal(fs.readFileSync(w.hookFile(all[0]), 'utf8'), stale);
  const claude = all[0];
  assert.match(to(w, claude)[0].text, /^【上下文 47 万】/);
  claude.usage(525_000); await w.run();
  assert.equal(to(w, claude).length, 2, '涨 5 万再提醒');
  claude.usage(90_000); await w.run();
  claude.usage(480_000); await w.run();
  assert.equal(to(w, claude).length, 3, '回落再越线重新提醒');
  assert.equal(new Set(to(w, claude).map((s) => s.key)).size, 3, '三次用不同的编号，不会被当成同一条');
});

test('窗口巡查下次读新线和步长，错误值回退并记日志', async t => {
  const w = world(t);
  w.sending = true;
  const p = w.add('claude');
  const home = process.env.HERDWARDEN_HOME;
  process.env.HERDWARDEN_HOME = w.root;
  t.after(() => { process.env.HERDWARDEN_HOME = home; });
  const save = contextReminders => fs.writeFileSync(path.join(w.root, 'config.json'),
    JSON.stringify({ scheduler: { contextReminders } }));
  p.usage(210_000);
  await w.run();
  assert.equal(to(w, p).length, 0);
  save({ first: 200_000, step: 10_000 });
  await w.run();
  assert.equal(to(w, p).length, 1);
  p.usage(220_000);
  await w.run();
  assert.equal(to(w, p).length, 2);
  save({ first: 'bad', step: 0 });
  await w.run();
  await w.run();
  assert.equal(w.log().filter(r => r.kind === 'warning' && r.what === 'context').length, 2);
  p.usage(300_000);
  await w.run();
  assert.equal(to(w, p).length, 3);
});

test('上下文提醒按上次送达用量算增量，压缩后重新计数', async t => {
  const w = world(t);
  w.sending = true;
  const p = w.add('claude');
  const check = async (used, count) => {
    w.now += 58_000;
    p.usage(used);
    await w.run();
    assert.equal(to(w, p).length, count, String(used));
  };
  w.result = { how: 'queue', delivery: 'received' };
  await check(498_217, 1);
  await check(504_490, 1);
  await check(548_216, 1);
  w.result = { how: 'queue', delivery: 'sending' };
  await check(548_217, 2);
  await check(551_000, 2);
  await check(299_999, 2);
  await check(300_000, 3);
});

test('钩子说过的不再说；钩子装着时先等它 60 秒', async (t) => {
  const w = world(t);
  w.sending = true;
  w.hookOn('claude'); w.hookOn('kimi');
  const said = w.add('claude'), quiet = w.add('kimi');
  said.usage(320_000); quiet.usage(320_000);
  fs.mkdirSync(path.dirname(w.hookFile(said)), { recursive: true });
  fs.writeFileSync(w.hookFile(said), JSON.stringify({ bucket: 0, ctx: 320_000, policy: 'always-v1' }));
  await w.run();
  assert.equal(w.sent.length, 0, '还在等钩子');
  w.now += 61_000; await w.run();
  assert.equal(to(w, said).length, 0);
  assert.equal(to(w, quiet).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(w.hookFile(quiet), 'utf8')).by, 'patrol', '装着钩子时占住那一档');
  assert.ok(w.log().some((r) => r.session === said.sid && r.why === 'hook-already'));
  // 后台任务留下的记录（另一种策略）不算窗口里提醒过
  const back = w.add('claude'); back.usage(470_000);
  fs.writeFileSync(w.hookFile(back), JSON.stringify({ bucket: 0, policy: 'background-v1' }));
  await w.run(); w.now += 61_000; await w.run();
  assert.equal(to(w, back).length, 1);
});

test('正在干活、等审批、用户在打字都不往里送；打字时弹一次桌面通知，空下来再送', async (t) => {
  const w = world(t);
  w.sending = true;
  const busy = w.add('codex', { status: 'working' }), blocked = w.add('claude', { status: 'blocked' }), typing = w.add('claude');
  for (const p of [busy, blocked, typing]) p.usage(470_000);
  typing.screen = DRAFT.claude;
  await w.run(); w.now += 90_000; await w.run();
  assert.equal(w.sent.length, 0);
  assert.equal(w.popups.length, 1, '同一件事只弹一次');
  assert.match(w.popups[0].text, /输入框里有字/);
  assert.equal(fs.existsSync(w.hookFile(typing)), false);
  typing.screen = SCREEN.claude; busy.status = 'idle'; busy.seq = 2;
  await w.run();
  assert.equal(to(w, typing).length, 1);
  assert.equal(to(w, busy).length, 1, '刚空下来，没装钩子不用等');
});

const RULE = '─'.repeat(40);
const BUSY = (text = '') => `✶ Vibing… (12s)\n${RULE}\n❯ ${text}\n${RULE}\n  状态栏\n  ⏵⏵ bypass permissions on · esc to interrupt`;
test('Claude 一直在干活也送得进去：输入框空着就排队送；别家只有主线这一轮已结束才送；没送成的原因每档记一条', async (t) => {
  const w = world(t);
  w.sending = true;
  const claude = w.add('claude', { status: 'working' }), codex = w.add('codex', { status: 'working' }), waiting = w.add('codex', { status: 'working' }),
    typing = w.add('claude', { status: 'working' }), menu = w.add('claude', { status: 'working' }), asked = w.add('claude', { status: 'blocked' });
  for (const p of w.panes) p.usage(320_000);
  waiting.done(T0 - 60_000);
  claude.screen = BUSY(); typing.screen = BUSY('打了一半'); menu.screen = BUSY() + '\n  Enter to confirm';
  await w.run(); await w.run();
  assert.deepEqual([to(w, claude).length, to(w, waiting).length, to(w, codex).length], [1, 1, 0]);
  assert.equal(to(w, claude)[0].whenBusy, 'queue');
  const why = (p) => w.log().filter((r) => r.session === p.sid && r.kind === 'skip' && r.what === 'context').map((r) => r.why);
  assert.deepEqual([codex, typing, menu, asked].map(why), [['working'], ['draft'], ['approval'], ['approval']]);
  // 下一档又没送成，再记一条
  codex.usage(370_000); await w.run();
  assert.deepEqual(why(codex), ['working', 'working']);
  assert.deepEqual(w.log().filter((r) => r.session === codex.sid && r.why === 'working').map((r) => r.bucket), [0, 1]);
});

test('无压缩设置时，按会话容量或状态栏占用率判断紧急线',async t=>{
  const w=world(t);
  w.sending=true;
  for(const [client,screen] of [['codex',codexScreen([])],['agy',agyScreen([])],['kimi',kimiBusy().replace('3% (24k/1M)', '99% (990k/1M)')]]){
    const p=w.add(client,{status:'working'});
    p.usage(1_010_000);
    p.screen=screen;
  }
  await w.run();
  for(const p of w.panes)assert.equal(to(w,p)[0]?.whenBusy,'now',p.client);
});

test('四家首次提醒已近线都走立即送，不假设命令转后台',async t=>{
  const w=world(t);
  w.sending=true; w.compactAt=660_000;
  const screens={claude:BUSY(),agy:agyScreen([]),kimi:kimiBusy([]),codex:codexScreen([])};
  for(const client of CLIENTS){
    const p=w.add(client,{status:'working'});
    p.screen=screens[client]; p.usage(640_000);
  }
  await w.run();
  for(const p of w.panes)assert.equal(to(w,p)[0]?.whenBusy,'now',p.client);
  assert.equal(w.notices.list().length,4);
  for(const n of w.notices.list())assert.doesNotMatch(n.text,/转到.*后台/);
});

test('一直送不进去半小时记进告知，送到了撤掉；离自动压缩只差一档还没送到就改用立即送并告诉用户', async (t) => {
  const w = world(t);
  w.sending = true;
  const codex = w.add('codex', { status: 'working' }), claude = w.add('claude', { status: 'working' }), fine = w.add('claude', { status: 'working' });
  w.compactAt = 667_000;
  codex.usage(470_000); claude.usage(470_000); fine.usage(560_000);
  claude.screen = BUSY('打了一半'); fine.screen = BUSY();
  await w.run();
  assert.deepEqual(w.notices.list(), [], '刚没送成还不打扰用户');
  w.now += 31 * 60_000; await w.run();
  assert.deepEqual(w.notices.list().map((n) => [n.kind, n.session]).sort(), [['reminder', codex.sid], ['reminder', claude.sid]].sort());
  const stuck = w.notices.list().find((n) => n.session === codex.sid);
  assert.equal(stuck.visible, true);
  assert.match(stuck.text, /47 万.*一直在干活/);
  assert.ok(stuck.name && stuck.text.startsWith(`窗口「${stuck.name}」（面板 ${stuck.pane}）上下文到`), '正文自己说得清是哪个窗口');
  codex.status = 'idle'; codex.seq = 2; await w.run();
  assert.deepEqual(w.notices.list().map((n) => n.session), [claude.sid]);
  // 快压缩了：之前一次都没送到的用立即送；前面送到过的照常排队
  claude.usage(620_000); fine.usage(620_000); claude.screen = BUSY();
  await w.run();
  assert.equal(to(w, claude).at(-1).whenBusy, 'now');
  assert.deepEqual(to(w, fine).map((s) => s.whenBusy), ['queue', 'queue']);
  assert.match(w.notices.list().find((n) => n.session === claude.sid).text, /立即送/);
  assert.deepEqual(w.notices.pending(), []);
  claude.usage(100_000); await w.run();
  assert.deepEqual(w.notices.list(), [], '压缩或交接以后撤掉');
});

test('自动压缩线读账号设置：先看这个型号的，再看总的；关了自动压缩、别家都没有', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 's.jsonl'), id = newSid();
  put(file, { type: 'api-request', querySource: 'repl_main_thread', params: { model: 'claude-opus-9[1m]' } });
  const at = (settings, client = 'claude') => { fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(settings)); return compactLine({ client, home: root, sessionId: id, file }); };
  assert.equal(at({ autoCompactWindow: 500_000 }), 467_000);
  assert.equal(at({ autoCompactWindow: 500_000, modelSettings: { 'claude-opus-9': { autoCompactWindow: 700_000 } } }), 667_000);
  assert.equal(at({}), null);
  assert.equal(at({ autoCompactWindow: 500_000, autoCompactEnabled: false }), null);
  assert.equal(at({ autoCompactWindow: 500_000 }, 'codex'), null);
});

test('身份变了、认不准、记录读不懂都不动，一个窗口出错不影响别的', async (t) => {
  const w = world(t);
  w.sending = true;
  const swapped = w.add('claude'), twin = w.add('codex'), other = w.add('codex', { sid: twin.sid }), nameless = w.add('kimi', { sid: null });
  const broken = w.add('agy'), garbled = w.add('kimi'), missing = w.add('claude'), bad = w.add('claude'), fine = w.add('claude');
  for (const p of [swapped, twin, fine, bad]) p.usage(470_000);
  swapped.swapped = newSid(); // 列清单之后换了会话
  fs.mkdirSync(path.dirname(broken.file), { recursive: true }); fs.writeFileSync(broken.file, '不是数据库');
  put(garbled.file); fs.writeFileSync(garbled.file, '{"type":\n');
  bad.broken = true; bad.usage(10); // 这个窗口问标签时 Herdr 出错
  fine.done(T0);
  const counts = await w.run();
  assert.deepEqual(w.sent.map((s) => s.sessionId).sort(), [fine.sid]);
  assert.equal(counts.errors, 1);
  const rows = w.log();
  assert.ok(rows.some((r) => r.why === 'two-panes' && r.pane === other.pane));
  assert.ok(rows.some((r) => r.why === 'no-session' && r.pane === nameless.pane));
  assert.ok(rows.some((r) => r.kind === 'unreadable' && r.session === broken.sid));
  assert.ok(rows.some((r) => r.kind === 'unreadable' && r.what === 'state' && r.session === garbled.sid));
  assert.ok(rows.some((r) => r.kind === 'unreadable' && r.what === 'record' && r.session === missing.sid));
  assert.ok(rows.some((r) => r.kind === 'error' && r.session === bad.sid));
});

test('四家的结束状态读得对', (t) => {
  const w = world(t);
  for (const client of CLIENTS) {
    const p = w.add(client), read = () => lastEvent(client, p.sid, p.file);
    p.usage(1000);
    p.done(T0); if (client !== 'claude') assert.equal(read().kind, 'done', client);
    p.transport(T0); assert.equal(read().kind, 'transport', client); assert.ok(read().id, client);
    p.user(T0 + 1000); assert.notEqual(read().kind, 'transport', client + ' 用户接手后不再算中断');
    p.quota(T0 + 2000, T0 + 3_600_000); assert.equal(read().kind, 'quota', client);
    assert.equal(read().at, T0 + 2000, client);
  }
  const p = w.add('codex'); p.usage(1); p.quota(T0); fs.appendFileSync(p.file, '{"type":"event_');
  assert.equal(lastEvent('codex', p.sid, p.file).kind, 'unknown', '最后一行没写完');
  assert.equal(lastEvent('codex', p.sid, path.join(w.root, 'none')).kind, 'unknown');
});

test('掉线和额度中断续跑：四家各发一次「继续」，同一件事不发第二次', async (t) => {
  const w = world(t);
  w.sending = true;
  const dropped = CLIENTS.map((c) => { const p = w.add(c); p.usage(1000); p.transport(T0); return p; });
  const spent = CLIENTS.map((c) => { const p = w.add(c); p.usage(1000); p.quota(T0, T0 + 3_600_000); return p; });
  const fresh = () => Object.fromEntries(CLIENTS.map((c) => ['a-' + c, { status: 'ok', observedAt: w.now, windows: [{ state: 'known', remainingPercent: 60 }] }]));
  await w.run();
  assert.equal(w.sent.length, 0, '掉线刚发生，先等一会儿');
  w.now += 150_000; w.rows = fresh(); await w.run();
  assert.deepEqual(dropped.map((p) => to(w, p).length), [1, 1, 1, 1]);
  assert.equal(to(w, dropped[0])[0].text, resumeText('transport'));
  assert.equal(to(w, spent[0]).length + to(w, spent[3]).length, 0, 'Claude、agy 按记录里的重置时间等');
  w.now += 250_000; w.rows = fresh(); await w.run();
  assert.equal(to(w, spent[1]).length + to(w, spent[2]).length, 2, 'Codex、Kimi 看中断之后读到的额度');
  w.now = T0 + 3_700_000; await w.run();
  assert.deepEqual(spent.map((p) => to(w, p).length), [1, 1, 1, 1]);
  assert.equal(to(w, spent[0])[0].text, resumeText('quota'));
  w.now += 3_600_000; await w.run(); await w.run();
  assert.equal(w.sent.length, 8, '记录还停在原处也不重发');
});

test('额度读数要是中断之后的；读到零就记下重置时间', () => {
  const row = (observedAt, remaining, resetsAt) => ({ status: 'ok', observedAt, windows: [{ state: 'known', remainingPercent: remaining, resetsAt }] });
  const rec = { at: T0 };
  assert.equal(quotaBack(rec, row(T0 - 1000, 80), T0 + 900_000), false, '旧读数');
  assert.equal(quotaBack(rec, { status: 'unavailable' }, T0 + 900_000), false);
  assert.equal(quotaBack(rec, row(T0 + 120_000, 0, T0 + 500_000), T0 + 400_000), false);
  assert.equal(rec.resetsAt, T0 + 500_000);
  assert.equal(quotaBack(rec, null, T0 + 500_000), false);
  assert.equal(quotaBack(rec, null, T0 + 561_000), true);
});

test('不该续的都不续：用户停的、等审批、别的窗口接手、线路没好、太久、连续太多', async (t) => {
  const w = world(t);
  w.sending = true;
  const later = () => { w.now += 180_000; return w.run(); };
  const stopped = ['claude', 'codex', 'kimi', 'agy'].map((c) => { const p = w.add(c); p.usage(1000); p.transport(T0); p.user(T0 + 5000); return p; });
  const approval = w.add('codex', { status: 'blocked' }); approval.transport(T0);
  const stale = w.add('codex'); stale.transport(T0 - 7 * 3_600_000);
  await later();
  assert.equal(w.sent.length, 0);
  assert.ok(w.log().some((r) => r.why === 'stale' && r.session === stale.sid));
  assert.ok(w.log().some((r) => r.why === 'approval' && r.session === approval.sid));

  const moved = w.add('kimi'); moved.transport(T0);
  w.links = [{ closes: true, from: { sessionId: moved.sid, client: 'kimi' } }];
  await later(); assert.equal(to(w, moved).length, 0);
  w.links = [];

  // 以前派出来的子窗另有盯窗进程管，现在没有了，和普通窗口一样续
  const child = w.add('claude'); child.usage(1000); child.transport(T0 + 200_000);
  w.registrations[child.pane] = { role: 'child', window: { paneId: child.pane, terminalId: 'term-' + child.pane, workspaceId: 'w1', client: 'claude', sessionId: child.sid } };
  w.now += 200_000; await later(); assert.equal(to(w, child).length, 1);

  const line = w.add('claude'); line.usage(1000); line.transport(w.now);
  w.ready = false; await later(); assert.equal(to(w, line).length, 0);
  w.ready = true; await w.run(); assert.equal(to(w, line).length, 1);

  const flaky = w.add('codex');
  for (let i = 0; i < 5; i++) { flaky.transport(w.now); await later(); }
  assert.equal(to(w, flaky).length, 3, '接连中断只续 3 次');
  assert.equal(w.popups.filter((p) => /不再续/.test(p.text)).length, 2, '之后每次中断提醒用户一次');
});

test('活已经交给续窗、或正在交接的窗口，快满和起名也不送', async (t) => {
  const w = world(t);
  w.sending = true;
  const old = w.add('codex', { label: '未命名·p' }); old.usage(470_000); old.done(T0);
  w.links = [{ closes: true, from: { sessionId: old.sid, client: 'codex' } }];
  await w.run(); w.now += 90_000; await w.run();
  w.links = [];
  const busy = { find: () => [], busy: (pane) => pane === old.pane };
  await w.run({ links: busy });
  assert.equal(w.sent.length, 0);
  assert.equal(fs.existsSync(w.hookFile(old)), false);
});

test('用户停掉的、中断停住的窗口不发快满提醒；中断续上之后再提醒', async (t) => {
  const w = world(t);
  w.sending = true;
  const stopped = CLIENTS.map((c) => { const p = w.add(c, { label: '未命名·p' }); p.usage(470_000); p.user(T0); return p; });
  const spent = w.add('codex'); spent.usage(470_000); spent.quota(T0);
  await w.run(); w.now += 90_000; await w.run();
  for (const p of stopped.filter((p) => p.client !== 'agy')) assert.equal(to(w, p).length, 0, p.client);
  assert.equal(to(w, spent).length, 0, '等额度的不发');
  assert.ok(w.log().some((r) => r.what === 'context' && r.why === 'stopped'));
  spent.done(w.now); await w.run();
  assert.equal(to(w, spent).length, 1);
  const r = await compare({ data: w.root, hookDir: path.join(w.root, 'none'), registry, registryData: w.data });
  assert.match(r.context.find((x) => x.session === stopped[0].sid).act, /不发（stopped）/);
  assert.equal(r.context.find((x) => x.session === spent.sid).act, '会发');
});

test('agy 会话库读不出窗口大小时按状态栏快照定提醒线', async (t) => {
  const w = world(t);
  w.sending = true;
  const p = w.add('agy');
  const db = agyDb(p.file); db.prepare('INSERT INTO gen_metadata(data) VALUES(?)').run(msg(1, msg(4, num(2, 1000), num(5, 359_000)))); db.close();
  const cache = path.join(w.homes.agy, 'antigravity-cli', 'cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, `ctx-${p.sid}.json`), JSON.stringify({ winSize: 1_048_576, model: 'm' }));
  await w.run();
  assert.equal(w.log().find((r) => r.kind === 'context' && r.session === p.sid).level, 350_000, '大窗口每 5 万一档');
});

test('发之前用户自己接着干了就不发；没送出去下次再试，钩子记录放回原样', async (t) => {
  const w = world(t);
  w.sending = true;
  const late = w.add('codex'); late.usage(1000); late.transport(T0);
  w.now += 180_000;
  const screen = (pane) => { late.done(w.now); late.user(w.now); return SCREEN.codex; };
  await w.run({ screen });
  assert.equal(to(w, late).length, 0);

  const p = w.add('claude'); p.usage(470_000);
  fs.mkdirSync(path.dirname(w.hookFile(p)), { recursive: true });
  const before = JSON.stringify({ bucket: 0, policy: 'background-v1' });
  fs.writeFileSync(w.hookFile(p), before);
  w.hookOn('claude');
  await w.run(); w.now += 61_000;
  w.result = { how: 'toast', detail: '主窗刚有动静，已弹桌面通知' };
  await w.run();
  assert.equal(fs.readFileSync(w.hookFile(p), 'utf8'), before);
  assert.match(w.shown.at(-1)[1], /没能送进去/);
  w.result = new Error('两种通知都没弹出');
  await w.run();
  assert.equal(fs.readFileSync(w.hookFile(p), 'utf8'), before);
  w.result = { how: 'woke', detail: '主窗已收到' };
  await w.run(); await w.run();
  assert.equal(to(w, p).length, 3);
  assert.equal(JSON.parse(fs.readFileSync(w.hookFile(p), 'utf8')).by, 'patrol');
  // 送出了但没核实到：当作送过，不重发
  const unsure = w.add('claude'); unsure.usage(470_000);
  w.result = { how: 'toast', detail: '已送进主窗，但没核实到它收到' };
  await w.run(); w.now += 61_000; await w.run(); await w.run();
  assert.equal(to(w, unsure).length, 1);
});

test('起名：空标签补临时名，第一轮做完还没正式名提醒一次', async (t) => {
  const w = world(t);
  const bare = w.add('codex', { label: '7' }), unnamed = w.add('kimi', { label: '未命名·project' }), named = w.add('codex'), fresh = w.add('agy', { label: '未命名·x' });
  bare.done(T0); unnamed.done(T0); named.done(T0); fresh.transport(T0);
  const pending = w.add('claude', { label: '未命名·y' }); pending.usage(1000);
  put(path.join(w.root, 'user', '.claude', 'window-title-pending', pending.sid + '.txt'));
  w.sending = true;
  await w.run();
  assert.deepEqual(w.renames, [[bare.tab, '未命名·project·1']]);
  assert.equal(w.sent.length, 0, '先等 60 秒');
  w.now += 61_000; await w.run(); await w.run();
  assert.equal(to(w, unnamed).length, 1);
  assert.equal(to(w, unnamed)[0].text, namingText());
  assert.equal(to(w, bare).length, 1, '补了临时名的这一轮做完也提醒');
  assert.equal(to(w, named).length + to(w, pending).length + to(w, fresh).length, 0);
  assert.equal(w.renames.length, 1);
});

test('开关在运行中改，下一条就生效；记录模式记过的事打开发送后照样办', async (t) => {
  const w = world(t);
  const p = w.add('codex'); p.usage(470_000);
  await w.run();
  assert.equal(w.sent.length, 0);
  w.sending = true;
  await w.run();
  assert.equal(to(w, p).length, 1);
});

test('同时只跑一个；上一个进程没了锁能收回', async (t) => {
  const w = world(t);
  const store = openStore(path.join(w.root, 'patrol'));
  assert.equal(store.lock(), true);
  assert.deepEqual(await w.run({ now: () => Date.now() }), { busy: true });
  store.unlock();
  fs.writeFileSync(store.files.lock, '999999999');
  assert.equal((await w.run()).windows, 0);
  assert.equal(fs.existsSync(store.files.lock), false);
});

test('对比：一致、多报、漏报、待定分得开，后台任务不算；agy 续跑和计划任务日志对', async (t) => {
  const w = world(t);
  const hookDir = path.join(w.root, 'hook-seen');
  const receipt = (p, at, outcome = 'emitted') => put(path.join(hookDir, `events-${p.client}-2026-12-22.jsonl`), { id: 'context-watch', client: p.client, sessionId: p.sid, at, outcome });
  const record = (p, policy) => { fs.mkdirSync(path.dirname(w.hookFile(p)), { recursive: true }); fs.writeFileSync(w.hookFile(p), JSON.stringify({ bucket: 0, policy })); };
  for (const c of CLIENTS) w.hookOn(c);
  const same = w.add('claude'), extra = w.add('codex'), pending = w.add('kimi', { status: 'working' }), missed = w.add('claude'), back = w.add('claude'), agy = w.add('agy');
  for (const p of [same, extra, pending]) p.usage(470_000);
  missed.usage(100_000);
  agy.usage(1000); agy.quota(T0, T0 + 60_000);
  // 记录里的时间用现在，和钩子记录文件的修改时间对得上
  w.now = Date.now();
  await w.run();
  w.now += 130_000; await w.run();
  receipt(same, w.now - 100_000); record(same, 'always-v1');
  receipt(missed, w.now - 50_000); record(missed, 'always-v1');
  receipt(back, w.now - 50_000); record(back, 'background-v1'); // 后台任务：巡查看得到会话但不是窗口记录
  receipt(extra, w.now - 100_000, 'completed');

  const log = path.join(w.root, 'agy.log');
  const stamp = (t) => { const d = new Date(t), two = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };
  fs.writeFileSync(log, `[${stamp(w.now)}] 已叫醒 某某（${agy.pane}）\n[${stamp(w.now)}] 已叫醒 别的（w9:p9）\n`);
  const r = await compare({ data: w.root, agyLog: log, hookDir, registry, registryData: w.data });
  const of = (p) => r.context.filter((x) => x.session === p.sid).map((x) => x.result);
  assert.deepEqual(of(same), ['一致']);
  assert.deepEqual(of(extra), ['多报']);
  assert.deepEqual(of(pending), ['待定']);
  assert.deepEqual(of(missed), ['漏报']);
  // 巡查见过的会话，回执照算；后台任务巡查见不到，才按记录里的策略排除
  assert.deepEqual(r.agy.rows.map((x) => [x.pane, x.result]).sort(), [[agy.pane, '一致'], ['w9:p9', '漏报']].sort());
  assert.match(format(r), /快满提醒：一致 1，多报 1/);

  // 不在巡查范围、记录又是后台的那种回执不算漏报
  const hidden = { client: 'claude', sid: newSid() };
  RECORD.claude.usage(FILES.claude(w.homes.claude, hidden.sid), hidden.sid, 470_000);
  receipt(hidden, w.now); record(hidden, 'background-v1');
  const again = await compare({ data: w.root, hookDir, registry, registryData: w.data });
  assert.equal(again.context.filter((x) => x.session === hidden.sid).length, 0);
});

test('按客户端关掉：那家不提醒、不续跑，只记一条跳过；别家照常', async (t) => {
  const w = world(t); w.sending = true; w.off = ['auto-continue/kimi', 'auto-resume/kimi'];
  const full = Object.fromEntries(['codex', 'kimi'].map((c) => [c, w.add(c)])), cut = Object.fromEntries(['codex', 'kimi'].map((c) => [c, w.add(c)]));
  for (const p of Object.values(full)) { p.usage(460_000); p.done(T0 - 600_000); }
  for (const p of Object.values(cut)) { p.usage(1000); p.transport(T0 - 600_000); }
  for (let i = 0; i < 3; i++) { await w.run(); w.now += 60_000; }
  assert.deepEqual([full.codex, cut.codex, full.kimi, cut.kimi].map((p) => to(w, p).length), [1, 1, 0, 0]);
  const skips = w.log().filter((r) => r.why === 'switched-off');
  assert.deepEqual(skips.map((r) => [r.client, r.what]).sort(), [['kimi', 'context'], ['kimi', 'resume']]);
  // 打开后下一遍就补上
  w.off = []; await w.run();
  assert.deepEqual([full.kimi, cut.kimi].map((p) => to(w, p).length), [1, 1]);
});

// ---- 出错记录 ----
test('出错记下是哪条命令、哪一类；Herdr 连着两次没回应就收掉这一遍', async (t) => {
  const w = world(t);
  w.sending = true;
  const all = Array.from({ length: 5 }, () => { const p = w.add('codex'); p.usage(1000); return p; });
  w.hang = (args) => args[0] === 'tab';
  const counts = await w.run();
  assert.deepEqual([counts.windows, counts.errors], [2, 2]);
  const rows = w.log().filter((r) => r.kind === 'error' || r.kind === 'stop');
  assert.deepEqual(rows.map((r) => [r.kind, r.step, r.category, r.why, r.left]), [
    ['error', 'herdr tab get', 'timeout', undefined, undefined], ['error', 'herdr tab get', 'timeout', undefined, undefined],
    ['stop', undefined, undefined, 'herdr-no-reply', 3]]);
  assert.doesNotMatch(fs.readFileSync(path.join(w.root, 'patrol', 'events.jsonl'), 'utf8'), /不该进记录/);
  // 只有一个窗口超时、别的照常回应，不提前收
  w.hang = (args) => args[0] === 'tab' && args[2] === all[1].tab;
  assert.deepEqual((await w.run()).windows, 5);
  // 清单都拿不到：记一条再照旧退出
  w.hang = () => true;
  await assert.rejects(w.run());
  assert.deepEqual(w.log().at(-1).step, 'herdr agent list');
});

test('错误分类：超时、找不到面板、退出码、读不懂的回复', (t) => {
  assert.deepEqual(failure({ herdr: { timeout: true, exit: null } }), { category: 'timeout' });
  assert.deepEqual(failure({ herdr: { exit: 1, code: 'pane_not_found' } }), { category: 'gone', code: 'pane_not_found' });
  assert.deepEqual(failure({ herdr: { exit: 2 } }), { category: 'exit', exit: 2 });
  assert.deepEqual(failure(new SyntaxError('x')), { category: 'bad-reply' });
  assert.deepEqual(failure(new Error('带正文的话')), { category: 'other', code: 'Error' });
  const env = { HERDR_BIN_PATH: process.execPath };
  assert.throws(() => herdrCall(env, '-e', 'console.error(JSON.stringify({error:{code:"tab_not_found"}}));process.exit(1)'), (e) => failure(e).category === 'gone');
  assert.throws(() => herdrCall(env, '-e', 'setTimeout(()=>{},20000)'), (e) => failure(e).category === 'timeout');
});

// ---- 会话标题起名 ----
const TITLE = {
  claude: (w, p, title, given) => put(p.file, given ? { type: 'custom-title', customTitle: title, sessionId: p.sid } : { type: 'ai-title', aiTitle: title, sessionId: p.sid }),
  codex: (w, p, title) => put(path.join(w.homes.codex, 'session_index.jsonl'), { id: p.sid, thread_name: title }),
  kimi: (w, p, title, given) => { fs.writeFileSync(path.join(path.dirname(path.dirname(path.dirname(p.file))), 'state.json'), JSON.stringify({ id: p.sid, title, titleKind: given ? 'custom' : 'generated', isCustomTitle: !!given })); },
  agy: (w, p, title) => { const dir = path.join(w.homes.agy, 'antigravity-cli', 'annotations'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, p.sid + '.pbtxt'), `title:${JSON.stringify(title)} plan_execute:true\n`); },
};

test('四家做完第一轮用客户端的标题起「项目·标题」，不提醒；起过名的标签不动', async (t) => {
  const w = world(t);
  w.sending = true;
  const all = CLIENTS.map((c, i) => { const p = w.add(c, { label: '未命名·project' }); p.usage(1000); p.done(T0); TITLE[c](w, p, `修掉问题${i}`); return p; });
  const kept = w.add('claude', { label: '项目·用户起的' }); kept.usage(1000); TITLE.claude(w, kept, '别的标题');
  await w.run();
  assert.equal(w.renames.length, 0, '先等 60 秒');
  w.now += 61_000; await w.run(); await w.run();
  assert.deepEqual(w.renames, all.map((p, i) => [p.tab, `project·修掉问题${i}`]));
  assert.equal(w.sent.length, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(w.root, 'patrol', 'events.jsonl'), 'utf8'), /修掉问题/, '标题不进记录');
});

test('起过的会话名马上补到标签；重名带面板号；首句截断和开窗那轮的标题不算', async (t) => {
  const w = world(t);
  w.sending = true;
  const resumed = w.add('claude', { label: '7' }); resumed.usage(1000); TITLE.claude(w, resumed, '续1·主窗·项目', true);
  const named = w.add('codex', { label: '未命名·project' }); TITLE.codex(w, named, '平台·对账'); named.user(T0);
  w.add('codex', { label: 'project·同一件事' });
  const twin = w.add('codex', { label: '未命名·project' }); TITLE.codex(w, twin, '同一件事'); twin.done(T0);
  const boot = w.add('codex', { label: '未命名·project' }); TITLE.codex(w, boot, '设置启动命名'); boot.done(T0);
  const clipped = w.add('kimi', { label: '未命名·project' }); clipped.done(T0);
  fs.writeFileSync(path.join(path.dirname(path.dirname(path.dirname(clipped.file))), 'state.json'), JSON.stringify({ id: clipped.sid, title: '把首句原样截下来', titleKind: 'replaceable' }));
  await w.run();
  assert.deepEqual(w.renames, [[resumed.tab, '续1·主窗·项目'], [named.tab, '平台·对账']]);
  w.now += 61_000; await w.run(); await w.run();
  assert.deepEqual(w.renames.slice(2), [[twin.tab, 'project·同一件事·4']]);
  assert.deepEqual(w.sent.map((s) => s.sessionId).sort(), [boot.sid, clipped.sid].sort(), '没有能用的标题才提醒');
});

test('起名钩子还装着时不再提醒；标题照样起；只记录时不改标签', async (t) => {
  const w = world(t);
  w.hookOn('claude');
  fs.writeFileSync(path.join(w.homes.claude, 'settings.json'), 'context-watch.mjs window-title.mjs');
  const quiet = w.add('claude', { label: '未命名·project' }); quiet.usage(1000);
  const titled = w.add('claude', { label: '未命名·project' }); titled.usage(1000); TITLE.claude(w, titled, '看日志');
  await w.run(); w.now += 61_000; await w.run();
  assert.deepEqual([w.renames, w.sent], [[], []]);
  assert.ok(w.log().some((r) => r.kind === 'would' && r.what === 'rename' && r.source === 'generated'));
  w.sending = true; await w.run();
  assert.deepEqual(w.renames, [[titled.tab, 'project·看日志']]);
  assert.equal(w.sent.length, 0);
  assert.ok(w.log().some((r) => r.session === quiet.sid && r.what === 'name' && r.why === 'hook-already'));
});

test('拼名字：项目取开发根目录下第一层，工作树算所在项目，用户目录不当项目名', () => {
  const places = { projects: 'C:\\项目', home: 'C:\\people\\someone' };
  assert.equal(projectOf('C:\\项目\\示例\\tools\\x', places), '示例');
  assert.equal(projectOf('C:\\tools\\app\\.worktrees\\feat-x', places), 'app');
  assert.equal(projectOf('C:\\people\\someone', places), null);
  assert.equal(projectOf('C:\\项目', places), null);
  assert.equal(titledName('C:\\people\\someone', '<看> 一下\n日志', places), '看 一下 日志');
  assert.equal(titledName('C:\\项目\\示例', '别的·已经带项目', places), '别的·已经带项目');
  assert.equal(titledName('C:\\项目\\示例', '长'.repeat(200), places).length, 60);
});

// ---- 会话名落地 ----
function pend(w, p, name, at) {
  const file = path.join(w.root, 'user', '.claude', 'window-title-pending', p.sid + '.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, name);
  fs.utimesSync(file, new Date(at), new Date(at));
  return file;
}

test('交过的 Claude 会话名两分钟没落地，空闲且输入框空时发一次 /rename；生效后清掉待办', async (t) => {
  const w = world(t);
  const p = w.add('claude', { label: '项目·对账' }); p.usage(1000); p.done(T0);
  const file = pend(w, p, '项目·对账', T0);
  w.sending = true;
  await w.run(); w.now += 90_000; await w.run();
  assert.equal(w.prompts.length, 0, '先让状态栏那条办');
  w.now += 40_000; p.screen = DRAFT.claude; await w.run();
  p.screen = SCREEN.claude; p.status = 'working'; await w.run();
  assert.equal(w.prompts.length, 0, '在打字、在干活都不发');
  p.status = 'idle'; p.seq = 2; await w.run(); w.now += 61_000; await w.run(); await w.run();
  assert.deepEqual(w.prompts, [[p.pane, '/rename 项目·对账']]);
  assert.equal(fs.existsSync(file), true);
  TITLE.claude(w, p, '项目·对账', true);
  await w.run();
  assert.equal(fs.existsSync(file), false);
  assert.ok(w.log().some((r) => r.kind === 'landed'));
});

test('只记录时不发改名命令；交名后用户自己又改过就不发；后台钩子先落地了只清待办', async (t) => {
  const w = world(t);
  const p = w.add('claude', { label: '项目·旧名' }); p.usage(1000);
  pend(w, p, '项目·旧名', T0 - 600_000);
  await w.run(); w.now += 61_000; await w.run();
  assert.equal(w.prompts.length, 0);
  assert.ok(w.log().some((r) => r.kind === 'would' && r.what === 'land'));
  const sessions = path.join(w.homes.claude, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, '1.json'), JSON.stringify({ sessionId: p.sid, name: '用户后来改的', nameSource: 'user', nameSince: T0 }));
  w.sending = true; await w.run(); await w.run();
  assert.equal(w.prompts.length, 0);
  assert.ok(w.log().some((r) => r.why === 'renamed-since'));
  assert.equal(fs.existsSync(path.join(w.root, 'user', '.claude', 'window-title-pending', p.sid + '.txt')), false, '过时的待办作废');
});

test('状态栏那条已经发过改名命令的，巡查不再发；改标签失败不重试', async (t) => {
  const w = world(t);
  w.sending = true;
  const p = w.add('claude', { label: '项目·对账' }); p.usage(1000);
  pend(w, p, '项目·对账', T0 - 600_000);
  w.submitted = true;
  await w.run(); w.now += 61_000; await w.run();
  assert.equal(w.prompts.length, 0);
  assert.ok(w.log().some((r) => r.why === 'already-sent'));
  const q = w.add('codex', { label: '7' }); q.usage(1000);
  w.hang = (args) => args[0] === 'tab' && args[1] === 'rename';
  await w.run(); await w.run(); await w.run();
  assert.equal(w.calls.filter((c) => c.startsWith('tab rename')).length, 1);
});

test('状态栏发过改名命令能认出来，内容或时间不同不算', (t) => {
  const w = world(t);
  const env = { AI_WINDOW_TITLE_CACHE: path.join(w.root, 'titles') };
  fs.mkdirSync(env.AI_WINDOW_TITLE_CACHE, { recursive: true });
  const signature = createHash('sha256').update(JSON.stringify(['idle-rename', '项目·甲', 123.5])).digest('hex');
  fs.writeFileSync(path.join(env.AI_WINDOW_TITLE_CACHE, `abc.json.${signature}.submitted`), '');
  assert.equal(titleSignal.wasSubmitted('项目·甲', 123.5, env), true);
  assert.equal(titleSignal.wasSubmitted('项目·甲', 124, env), false);
  assert.equal(titleSignal.wasSubmitted('项目·乙', 123.5, env), false);
});

const renameSignature = (name, at) => titleSignal.signatureOf(['idle-rename', name, at]);
const titleEnv = (w, socket) => ({ AI_WINDOW_TITLE_CACHE: path.join(w.root, 'titles'), HERDR_SOCKET_PATH: socket });

test('改名命令只占一次：巡查先占到，状态栏那条就占不到，地址不同也一样', async (t) => {
  const w = world(t);
  const p = w.add('claude', { label: '项目·对账' }); p.usage(1000);
  const file = pend(w, p, '项目·对账', T0 - 600_000);
  w.sending = true;
  await w.run(); w.now += 61_000; await w.run();
  assert.equal(w.prompts.length, 1);
  assert.equal(titleSignal.claimSubmit(renameSignature('项目·对账', fs.statSync(file).mtimeMs), titleEnv(w, 'gateway')), false);
});

test('改名命令只占一次：状态栏那条先占到，巡查不发', async (t) => {
  const w = world(t);
  const p = w.add('claude', { label: '项目·对账' }); p.usage(1000);
  const file = pend(w, p, '项目·对账', T0 - 600_000);
  w.sending = true;
  assert.equal(titleSignal.claimSubmit(renameSignature('项目·对账', fs.statSync(file).mtimeMs), titleEnv(w, 'gateway')), true);
  // submitted 恒为 false：模拟「看的时候还没有，发之前被对方占了」
  await w.run(); w.now += 61_000; await w.run(); await w.run();
  assert.equal(w.prompts.length, 0);
  assert.ok(w.log().some((r) => r.what === 'land' && r.why === 'already-sent'));
});

test('改名命令占位出错不算发过：下一遍再试，占到以后不重发', async (t) => {
  const w = world(t);
  const p = w.add('claude', { label: '项目·对账' }); p.usage(1000);
  pend(w, p, '项目·对账', T0 - 600_000);
  w.sending = true;
  const broken = { claim: () => { throw new Error('占位目录写不了'); } };
  await w.run(broken); w.now += 61_000; await w.run(broken);
  assert.equal(w.prompts.length, 0);
  assert.ok(w.log().some((r) => r.kind === 'error' && r.step === 'land'));
  await w.run(); await w.run(); w.now += 61_000; await w.run();
  assert.equal(w.prompts.length, 1);
});

test('占位：两边地址不同只有一个占得到；旧版留下的占位仍有效', (t) => {
  const w = world(t);
  const a = renameSignature('项目·甲', 1), b = renameSignature('项目·乙', 1);
  assert.equal(titleSignal.claimSubmit(a, titleEnv(w, 'gateway')), true);
  assert.equal(titleSignal.claimSubmit(a, titleEnv(w, 'direct')), false);
  assert.equal(titleSignal.wasSubmitted('项目·甲', 1, titleEnv(w)), true);
  fs.writeFileSync(path.join(w.root, 'titles', `abc.json.${b}.submitted`), '');
  assert.equal(titleSignal.claimSubmit(b, titleEnv(w, 'direct')), false);
});

test('只记录模式不留占位文件', async (t) => {
  const w = world(t);
  const p = w.add('claude', { label: '项目·对账' }); p.usage(1000);
  pend(w, p, '项目·对账', T0 - 600_000);
  await w.run(); w.now += 61_000; await w.run();
  assert.ok(w.log().some((r) => r.kind === 'would' && r.what === 'land'));
  assert.equal(fs.existsSync(path.join(w.root, 'titles')), false);
});

test('改名命令留下的记录不算开了新一轮', (t) => {
  const w = world(t);
  const p = w.add('claude');
  p.transport(T0);
  put(p.file, { type: 'system', subtype: 'local_command', sessionId: p.sid, content: '<command-name>/rename</command-name>' },
    { type: 'user', isMeta: true, sessionId: p.sid, message: { role: 'user', content: '<system-reminder>\n改名了' } });
  assert.equal(lastEvent('claude', p.sid, p.file).kind, 'transport');
});

test('临时窗口空闲超过 15 分钟才关，开它的主窗不在也关；没标临时的不动', async (t) => {
  const w = world(t);
  w.sending = true;
  const temp = w.add('claude'), plain = w.add('claude');
  for (const p of [temp, plain]) p.usage(100_000);
  w.markTemporary(temp);
  await w.run();
  w.now += 15 * 60_000;
  await w.run();
  assert.deepEqual(w.closed, [], '刚好 15 分钟还不关');
  temp.seq = 2; // 中间有过活动，重新计时
  await w.run();
  w.now += 10 * 60_000;
  await w.run();
  assert.deepEqual(w.closed, []);
  w.now += 6 * 60_000;
  const counts = await w.run();
  assert.deepEqual([w.closed, counts.closed, counts.errors], [[temp.pane], 1, 0]);
  assert.ok(w.panes.includes(plain));
  const row = w.log().find((r) => r.what === 'close');
  assert.deepEqual([row.kind, row.session, row.result], ['sent', temp.sid, 'closed']);
  assert.ok(w.temporary.read(temp.pane).closedAt);
});

test('只记录模式只记一次本来会关；有草稿或被聚焦的临时窗口不关', async (t) => {
  const w = world(t);
  const temp = w.add('claude');
  temp.usage(100_000);
  w.markTemporary(temp);
  await w.run();
  w.now += 16 * 60_000;
  await w.run();
  await w.run();
  assert.deepEqual(w.closed, []);
  assert.equal(w.log().filter((r) => r.what === 'close' && r.kind === 'would').length, 1);
  w.sending = true;
  temp.screen = DRAFT.claude;
  await w.run();
  temp.screen = SCREEN.claude;
  temp.focused = true;
  await w.run();
  assert.deepEqual(w.closed, []);
  await w.run();
  const why = () => w.log().filter((r) => r.what === 'close' && r.kind === 'skip').map((r) => r.why);
  assert.deepEqual(why(), ['draft', 'focused'], '原因没变不重复记，变了再记一条');
  temp.focused = false;
  w.workloads = [{ pid: 2, name: 'node.exe', unreadable: true }];
  await w.run();
  w.workloads = [{ pid: 3, name: 'ping.exe' }];
  await w.run();
  await w.run();
  assert.deepEqual(why(), ['draft', 'focused', 'process-query', 'process']);
  assert.deepEqual(w.closed, []);
  w.workloads = [];
  await w.run();
  assert.deepEqual(w.closed, [temp.pane]);
});

test('每一遍先把排着的窗口消息投一遍；它出错只记一条，窗口照看', async (t) => {
  const w = world(t);
  w.sending = true;
  const p = w.add('claude');
  p.usage(470_000);
  const seen = [];
  const counts = await w.run({ tells: async (run) => { seen.push(run); return 2; } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sending(), true);
  assert.equal(seen[0].now, w.now);
  assert.equal(counts.sent, 3, '投出去的两条算进这一遍的条数，窗口自己的提醒照发');
  assert.equal(to(w, p).length, 1);
  w.now += 60_000;
  const bad = await w.run({ tells: async () => { throw new Error('坏了'); } });
  assert.equal(bad.errors, 1);
  assert.ok(w.log().some((r) => r.kind === 'error' && r.step === 'tells'));
});

test('无会话的临时启动提示超过 15 分钟才回收，普通窗保留', async t => {
  const w = world(t);
  w.sending = true;
  const temp = w.add('codex', { sid: null }), plain = w.add('codex', { sid: null });
  for (const p of [temp, plain]) p.screen = 'Trust project folder?\nThis allows pi to load .pi settings and resources';
  const folder = path.join(w.root, 'fixture', '试窗');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '启动状态.json'), JSON.stringify({
    temporary: true, independent: true, task: path.join(folder, '任务.md'), who: 'codex model',
    parent: { paneId: 'w1:p99', tabId: 'w1:t99', workspaceId: 'w1', terminalId: 'term-gone', client: 'claude', sessionId: newSid() },
    anchor: { paneId: temp.pane, tabId: temp.tab, workspaceId: 'w1', terminalId: 'term-' + temp.pane },
  }));
  await w.run();
  w.now += 15 * 60_000;
  await w.run();
  assert.deepEqual(w.closed, []);
  w.now++;
  await w.run();
  assert.deepEqual(w.closed, [temp.pane]);
});
