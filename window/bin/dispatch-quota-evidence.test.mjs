import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { quotaFailure } from './dispatch-quota-evidence.mjs';
import { agyScreen, codexScreen, kimiScreen } from '../test/queue-screens.mjs';
import { manualActions } from './dispatch-manual.mjs';
import { client as clientInfo } from './agents-registry.mjs';

const session = '11111111-a1a1-b2b2-c3c3-0123456789ab';
const turn = '22222222-a1a1-b2b2-c3c3-0123456789ab';
const next = '33333333-a1a1-b2b2-c3c3-0123456789ab';
const at = '2026-12-08T08:08:02.353Z';
const codex = (type, payload = {}) => ({ type: 'event_msg', timestamp: at, payload: { type, ...payload } });
const start = codex('task_started', { turn_id: turn, root_turn_id: turn });
const codexQuota = codex('task_complete', { turn_id: turn, root_turn_id: turn, error: { codex_error_info: 'usage_limit_exceeded' } });
const kimi = (type, data = {}) => ({ type, agentId: 'main', time: Date.parse(at), ...data });
const kimiQuota = kimi('turn.ended', { turnId: 6, reason: 'failed',
  error: { code: 'provider.api_error', name: 'APIProviderQuotaExhaustedError' } });
const claude = (type, data = {}) => ({ type, sessionId: session, isSidechain: false, timestamp: at, ...data });
const claudeQuota = claude('assistant', { uuid: turn, message: { role: 'assistant', model: '<synthetic>' },
  isApiErrorMessage: true, error: 'rate_limit', apiError: 'usage_limit_reached',
  apiErrorStatus: 429, apiErrorType: 'rate_limit_error', quotaLimits: { status: 'rejected' } });

function fixture(t, client, suffix = 'project') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-quota-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionId = client === 'kimi' ? 'session_' + session : session;
  const child = { client, paneId: 'w0:p0', sessionId };
  const env = {};
  let relative, head;
  switch (client) {
    case 'codex':
      env.CODEX_HOME = root;
      relative = 'sessions/2026/12/08/rollout-' + suffix + '-' + session + '.jsonl';
      head = { type: 'session_meta', payload: { id: session, session_id: session } };
      break;
    case 'kimi':
      env.KIMI_CODE_HOME = root;
      relative = 'sessions/' + suffix + '/' + sessionId + '/agents/main/wire.jsonl';
      head = { type: 'metadata', protocol_version: '1.5' };
      break;
    case 'claude':
      env.CLAUDE_CONFIG_DIR = root;
      relative = 'projects/' + suffix + '/' + session + '.jsonl';
      break;
  }
  const file = path.join(root, relative);
  const write = (rows, { header = head, ending = '\n', target = file } = {}) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, [...(header === null || !header ? [] : [header]), ...rows].map(row =>
      JSON.stringify(row)).join('\n') + ending);
  };
  return { root, child, env, write, file, run: extra => quotaFailure({ ...child, ...extra }, env) };
}

test('Codex accepts the last root terminal quota event, ignoring unrelated telemetry', t => {
  const { write, run } = fixture(t, 'codex');
  write([start, codexQuota, codex('token_count', { rate_limits: { used_percent: 100 } })]);
  assert.deepEqual(run(), { id: ['codex', session, turn, at].join(':'), at });
  assert.deepEqual(run(), run());
});

test('Codex rejects content, transient errors, approvals, policy refusals and nested failures', t => {
  const { write, run } = fixture(t, 'codex');
  const negatives = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: JSON.stringify(codexQuota) } },
    { type: 'response_item', payload: { type: 'function_call_output', output: JSON.stringify(codexQuota) } },
    codex('token_count', { rate_limits: { used_percent: 100 } }),
    codex('error', { codex_error_info: 'usage_limit_exceeded' }),
    codex('exec_approval_request', { error: codexQuota.payload.error }),
    codex('task_complete', { turn_id: turn, root_turn_id: turn, error: { codex_error_info: 'policy_violation', message: 'usage_limit_exceeded' } }),
    codex('task_complete', { turn_id: next, root_turn_id: turn, error: codexQuota.payload.error }),
    codex('task_complete', { turn_id: turn, root_turn_id: turn, error: { message: 'quota exhausted' } }),
  ];
  for (const negative of negatives) {
    write([start, negative]);
    assert.equal(run(), null, JSON.stringify(negative));
  }
});

test('later Codex activity, a different terminal outcome or rollback supersedes quota evidence', t => {
  const { write, run } = fixture(t, 'codex');
  for (const later of [
    codex('task_started', { turn_id: next, root_turn_id: next }),
    codex('task_complete', { turn_id: next, root_turn_id: next }),
    codex('turn_aborted', { turn_id: next }),
    codex('thread_rolled_back', { num_turns: 1 }),
    { type: 'turn_context', payload: { turn_id: next } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'retry' } },
  ]) {
    write([start, codexQuota, later]);
    assert.equal(run(), null, JSON.stringify(later));
  }
});

test('Kimi accepts only the native named main-agent provider quota failure', t => {
  const { write, run, child } = fixture(t, 'kimi');
  write([kimi('turn.prompt', { turnId: 6 }), kimiQuota, kimi('prompt.completed', { reason: 'failed' })]);
  assert.deepEqual(run(), { id: ['kimi', child.sessionId, 6, at].join(':'), at });
  for (const negative of [
    { ...kimiQuota, agentId: 'agent-0' }, { ...kimiQuota, reason: 'completed' },
    { ...kimiQuota, error: { ...kimiQuota.error, name: 'APIProviderRateLimitError' } },
    { ...kimiQuota, error: { message: 'APIProviderQuotaExhaustedError' } },
    kimi('context.append_loop_event', { event: { type: 'tool.result', result: kimiQuota } }),
  ]) {
    write([kimi('turn.prompt', { turnId: 6 }), negative]);
    assert.equal(run(), null, JSON.stringify(negative));
  }
});

test('Kimi clears stale failures when another main-agent turn starts or ends', t => {
  const { write, run } = fixture(t, 'kimi');
  for (const later of [kimi('turn.prompt', { turnId: 7 }), kimi('turn.ended', { turnId: 7, reason: 'completed' }),
    kimi('context.append_loop_event', { event: { type: 'step.begin', turnId: 7 } })]) {
    write([kimiQuota, later]);
    assert.equal(run(), null);
  }
});

test('Claude accepts structured terminal quota rejection but not a 429 retry, refusal or wrong sidechain/session', t => {
  const { write, run } = fixture(t, 'claude');
  write([claude('user'), claudeQuota, claude('system', { subtype: 'turn_duration' })]);
  assert.deepEqual(run(), { id: ['claude', session, turn, at].join(':'), at });
  for (const negative of [
    { ...claudeQuota, isSidechain: true }, { ...claudeQuota, sessionId: next },
    { ...claudeQuota, isApiErrorMessage: false },
    { ...claudeQuota, quotaLimits: { status: 'allowed' } },
    { ...claudeQuota, apiError: 'too_many_requests' },
    { ...claudeQuota, error: 'invalid_request', refusedMessageId: 'refusal' },
    claude('system', { subtype: 'api_error', error: claudeQuota, retryInMs: 100 }),
    claude('user', { message: { role: 'user', content: JSON.stringify(claudeQuota) } }),
  ]) {
    write([claude('user'), negative]);
    assert.equal(run(), null, JSON.stringify(negative));
  }
});

test('Claude clears its terminal quota record on subsequent user or assistant activity', t => {
  const { write, run } = fixture(t, 'claude');
  for (const later of [claude('user'), claude('assistant'), claude('system', { subtype: 'compact_boundary' })]) {
    write([claudeQuota, later]);
    assert.equal(run(), null);
  }
});

test('unbound, unsupported, incomplete, malformed or ambiguous logs fail closed', t => {
  const { root, write, file, run } = fixture(t, 'codex');
  write([start, codexQuota], { ending: '' });
  assert.equal(run(), null);
  write([start, codexQuota], { header: { type: 'session_meta', payload: { id: next } } });
  assert.equal(run(), null);
  write([start, codexQuota]);
  assert.equal(run({ client: 'agy' }), null);
  assert.equal(run({ paneId: '' }), null);
  assert.equal(run({ sessionId: '../' + session }), null);
  fs.appendFileSync(file, '{not-json}\n');
  assert.equal(run(), null);
  write([start, codexQuota]);
  write([start, codexQuota], { target: path.join(root, 'sessions/2026/12/07/rollout-other-' + session + '.jsonl') });
  assert.equal(run(), null);
});

test('the tail stays bounded and drops records outside its window', t => {
  const { write, run } = fixture(t, 'codex');
  const bulkTelemetry = codex('token_count', { irrelevant: '.'.repeat(4 * 1024 * 1024 + 64) });
  write([start, codexQuota, bulkTelemetry]);
  assert.equal(run(), null);
  write([bulkTelemetry, start, codexQuota]);
  assert.deepEqual(run(), { id: ['codex', session, turn, at].join(':'), at });
});

function vi(input) {
  let n = BigInt(input);
  const bytes = [];
  while (n >= 128n) {
    bytes.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  return Buffer.from([...bytes, Number(n)]);
}

function pb(fields) {
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (typeof value === 'number') return [vi(field * 8), vi(value)];
    const bytes = Buffer.from(value);
    return [vi(field * 8 + 2), vi(bytes.length), bytes];
  }));
}

function agyRow({ info = {}, retry = {}, bodyInfo = {}, status = 429, stepType = 17,
  rowType = stepType, system = 5, replayedText = null } = {}) {
  const created = pb([[1, Math.floor(Date.parse(at) / 1000)], [2, 353000000]]);
  const metadata = pb([[1, created], [3, system]]);
  const meta = { model: 'gemini-4-neon-medium', quotaResetTimeStamp: '2026-12-08T13:08:02Z',
    quotaResetDelay: '5h0m0s', uiMessage: 'true', ...info.metadata };
  const nativeInfo = { '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason: 'QUOTA_EXHAUSTED', domain: 'cloudcode-pa.googleapis.com', ...info, metadata: meta };
  const nativeRetry = { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '18000s', ...retry };
  const raw = { error: { code: status, status: 'RESOURCE_EXHAUSTED', message: 'arbitrary human text',
    details: [{ ...nativeInfo, ...bodyInfo }, nativeRetry] } };
  const transport = pb([[5, JSON.stringify(raw)], [7, status], [10, JSON.stringify(nativeInfo)], [10, JSON.stringify(nativeRetry)]]);
  const packet = pb([[1, stepType], [4, 3], [5, metadata],
    replayedText ? [140, replayedText] : [24, pb([[3, transport], [5, 1]])]]);
  return { rowType, metadata, packet };
}

function agyFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-agy-quota-evidence-'));
  const dir = path.join(root, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, session + '.db'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer);
    CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_format integer,
    has_subtrajectory integer, error_details blob, metadata blob, step_payload blob)`);
  db.prepare('INSERT INTO trajectory_meta VALUES (?,?,4,17)').run(turn, session);
  function set(row, idx = 3) {
    db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?,3,0,0,NULL,?,?)')
      .run(idx, row.rowType, row.metadata, row.packet);
  }
  const run = () => quotaFailure({ client: 'agy', paneId: 'w0:p0', sessionId: session },
    { [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: root });
  return { set, run, db };
}

test('agy accepts only native terminal Google RPC depletion for its bound Gemini session', t => {
  const { set, run } = agyFixture(t);
  set(agyRow());
  assert.deepEqual(run(), { id: ['agy', session, turn + '-3', at].join(':'), at });
  for (const item of [
    agyRow({ info: { reason: 'RATE_LIMIT_EXCEEDED' } }),
    agyRow({ info: { reason: 'SAFETY' } }),
    agyRow({ info: { domain: 'other.googleapis.com' } }),
    agyRow({ info: { metadata: { model: 'claude-opus-5-5-medium' } } }),
    agyRow({ info: { metadata: { quotaResetTimeStamp: '2026-12-08T12:58:02Z' } } }),
    agyRow({ retry: { retryDelay: '3s' } }),
    agyRow({ bodyInfo: { reason: 'RATE_LIMIT_EXCEEDED' } }),
    agyRow({ status: 403 }),
    agyRow({ system: 2 }),
    agyRow({ stepType: 132 }),
    agyRow({ stepType: 14, rowType: 17 }),
    agyRow({ replayedText: JSON.stringify({ reason: 'QUOTA_EXHAUSTED', explanation: 'Individual quota reached. Error ID: ' + turn }) }),
  ]) {
    set(item);
    assert.equal(run(), null);
  }
});

test('agy rejects wrong sessions, ambiguous trajectory rows, and later native steps', t => {
  const { set, run, db } = agyFixture(t);
  set(agyRow());
  for (const later of [14, 15, 132]) {
    set(agyRow({ stepType: later }), 4);
    assert.equal(run(), null);
  }
  db.exec('DELETE FROM steps WHERE idx=4');
  db.prepare('UPDATE trajectory_meta SET cascade_id=?').run(next);
  assert.equal(run(), null);
  db.prepare('UPDATE trajectory_meta SET cascade_id=?').run(session);
  db.prepare('INSERT INTO trajectory_meta VALUES (?,?,4,17)').run(next, session);
  assert.equal(run(), null);
});

// Exercise the real tell handler with native fixtures and a recording transport.
// No actual Herdr prompts or account-pool requests are sent during tests.
function tellFixture(child, deps = {}) {
  const sent = [];
  const actor = { paneId: 'w0:p1', verified: true, canDispatch: true };
  const pane = { pane_id: child.paneId, workspace_id: 'w0', tab_id: 'w0:t0', terminal_id: 't0',
    agent: child.client, agent_status: 'working', agent_session: {
      agent: child.client, source: clientInfo(child.client).capabilities.herdrSource, kind: 'id', value: child.sessionId
    } };
  const { tell } = manualActions({
    context: () => ({ actor, probe: () => 'live', herdr: (kind, op, id) => {
      assert.equal(op, 'get'); assert.equal(id, child.paneId);
      return { result: { [kind]: pane } };
    }, action: (...args) => sent.push(args) }),
    // 只模拟各自的空输入框，不碰真的 Herdr
    map: () => ({ items: [] }), sample: () => null, sessionOwner: () => null,
    screen: () => ({ claude: ['─'.repeat(40), '❯', '─'.repeat(40), '  状态栏'].join('\n'),
      codex: codexScreen([]), kimi: kimiScreen([]), agy: agyScreen([]) })[child.client], ...deps
  });
  return { sent, send: () => tell({ to: child.paneId, text: 'test' }) };
}

for (const [kind, exhausted, normal, network] of [
  ['codex', codexQuota, codex('task_complete', { turn_id: next, root_turn_id: next }),
    codex('task_complete', { turn_id: next, root_turn_id: next, error: { codex_error_info: 'http_connection_failed' } })],
  ['kimi', kimiQuota, kimi('turn.ended', { turnId: 7, reason: 'completed' }),
    { ...kimiQuota, error: { code: 'provider.api_error', name: 'APIConnectionError' } }],
  ['claude', claudeQuota, claude('assistant', { message: { role: 'assistant', stop_reason: 'end_turn' } }),
    { ...claudeQuota, apiErrorStatus: 503, apiError: 'service_unavailable' }],
]) {
  test('tell refuses native ' + kind + ' exhaustion without delivery, normal and network failures deliver', async t => {
    const { child, write, run } = fixture(t, kind);
    const { send, sent } = tellFixture(child, { quotaFailure: run });
    write([exhausted]);
    await assert.rejects(send(), /额度耗尽.*消息未投递/);
    assert.equal(sent.length, 0);
    write([exhausted, normal]);
    assert.equal((await send()).state, 'sent');
    write([exhausted, network]);
    assert.equal((await send()).state, 'sent');
    assert.equal(sent.length, 2);
  });
}

test('tell refuses native agy exhaustion without delivery, normal and rate-limit failures deliver', async t => {
  const { set, run } = agyFixture(t);
  const { send, sent } = tellFixture({ client: 'agy', paneId: 'w0:p0', sessionId: session }, { quotaFailure: run });
  set(agyRow());
  await assert.rejects(send(), /额度耗尽.*消息未投递/);
  assert.equal(sent.length, 0);
  set(agyRow({ info: { reason: 'RATE_LIMIT_EXCEEDED' } }));
  assert.equal((await send()).state, 'sent');
  set(agyRow());
  set(agyRow({ stepType: 14 }), 4);
  assert.equal((await send()).state, 'sent');
  assert.equal(sent.length, 2);
});

for (const kind of ['codex', 'kimi', 'claude', 'agy']) {
  test('tell reads fresh ' + kind + ' recipient account quota from the pool file and delivers when uncertain', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-tell-pool-'));
    const previous = process.env.AI_POOL_DIR;
    process.env.AI_POOL_DIR = root;
    t.after(() => {
      if (previous === undefined) delete process.env.AI_POOL_DIR;
      else process.env.AI_POOL_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const file = path.join(root, 'quota-latest.json');
    const child = { client: kind, paneId: 'w0:p0', sessionId: session };
    const now = Date.now();
    const exhausted = { state: 'known', remainingPercent: 0, resetsAt: now + 600000 };
    const quota = { status: 'ok', observedAt: now - 140000, windows: [exhausted] };
    const id = 'recipient-fixture';
    const other = { 'other-fixture': quota };
    let owner = { account: id };
    const write = accounts => fs.writeFileSync(file, JSON.stringify({ schema: 1, generatedAt: now, accounts }));
    const { send, sent } = tellFixture(child, { quotaFailure: () => null,
      sessionOwner: (client, sid) => { assert.equal(client, kind); assert.equal(sid, session); return owner; } });
    write({ ...other, [id]: quota });
    await assert.rejects(send(), /额度耗尽.*消息未投递/);
    write({ [id]: { ...quota, observedAt: now - 590000 } });
    await assert.rejects(send(), /额度耗尽.*消息未投递/);
    assert.equal(sent.length, 0);
    const withWindow = changes => ({ [id]: { ...quota, windows: [{ ...exhausted, ...changes }] } });
    const cases = [
      { ...other, ...withWindow({ remainingPercent: 20 }) },
      withWindow({ resetsAt: now - 1 }), withWindow({ resetsAt: null }), withWindow({ state: 'unknown' }),
      { [id]: { ...quota, observedAt: now - 601000 } },
      { [id]: { ...quota, observedAt: now + 60000 } },
      { [id]: { ...quota, status: 'unavailable' } }, other, null
    ];
    for (const accounts of cases) {
      write(accounts);
      assert.equal((await send()).state, 'sent');
    }
    fs.writeFileSync(file, '{not-json');
    assert.equal((await send()).state, 'sent');
    fs.unlinkSync(file);
    assert.equal((await send()).state, 'sent');
    write({ [id]: quota }); owner = null;
    assert.equal((await send()).state, 'sent');
    assert.equal(sent.length, cases.length + 3);
  });
}
