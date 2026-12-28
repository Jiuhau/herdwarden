import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readStatusline, record } from '../src/statusline-quota.mjs';

const MODULE = fileURLToPath(new URL('../src/statusline-quota.mjs', import.meta.url));
const NOW = Date.parse('2026-12-23T08:00:00Z');
const MINUTE = 60_000;
const FIVE = (NOW + 3 * 3600_000) / 1000;
const WEEK = (NOW + 3 * 86400_000) / 1000;
const iso = (ms) => new Date(ms).toISOString();

function lab(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-quota-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = (name) => path.join(root, name);
  const registry = path.join(root, 'accounts.json');
  fs.writeFileSync(registry, JSON.stringify({ accounts: [
    ['c1', 'claude'], ['c2', 'claude'], ['x1', 'codex'], ['g1', 'agy'], ['g2', 'agy'],
  ].map(([id, client]) => ({ id, client, home: home(id) })) }));
  const env = { HERDWARDEN_HOME: root, AI_POOL_DIR: path.join(root, 'quota'), AGENTS_REGISTRY_FILE: registry };
  let count = 0;
  const transcript = (at, dir = root) => {
    const file = path.join(dir, `t${++count}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'assistant', timestamp: iso(at), message: { model: 'm' }, source: 'MODEL', created_at: iso(at) }),
      JSON.stringify({ type: 'user', timestamp: iso(NOW) }),
    ].join('\n') + '\n');
    fs.utimesSync(file, new Date(NOW), new Date(NOW));
    return file;
  };
  const stored = (id) => path.join(root, 'quota', 'statusline', `${id}.json`);
  return { root, home, env, transcript, stored };
}

function claude(box, five, week, { at = NOW - MINUTE, account = 'c1', now = NOW, fiveReset = FIVE, weekReset = WEEK } = {}) {
  const limit = (used, reset) => (used === undefined ? undefined : { used_percentage: used, resets_at: reset });
  return record('claude', { transcript_path: box.transcript(at), rate_limits: { five_hour: limit(five, fiveReset), seven_day: limit(week, weekReset) } },
    { env: { ...box.env, CLAUDE_CONFIG_DIR: box.home(account) }, now });
}

const read = (box, id = 'c1', tool = 'claude', now = NOW) => readStatusline({ id, tool }, { maxAgeMs: 5 * MINUTE, env: box.env, now });
const left = (reading) => reading?.windows.map((w) => [w.key, w.remainingPercent]);

test('记下的只有账号、窗口、百分比、时间和来源；观察时间是最后一次回复', (t) => {
  const box = lab(t);
  assert.equal(claude(box, 10, 20), true);
  const data = JSON.parse(fs.readFileSync(box.stored('c1'), 'utf8'));
  assert.deepEqual(Object.keys(data), ['schema', 'account', 'source', 'windows']);
  assert.deepEqual(Object.keys(data.windows[0]), ['group', 'key', 'remainingPercent', 'resetsAt', 'observedAt']);
  assert.equal(read(box).observedAt, NOW - MINUTE);
  assert.deepEqual(left(read(box)), [['five_hour', 90], ['week', 80]]);
});

test('数值没变：有新回复才更新观察时间，每分钟最多一次；闲置重画不算', (t) => {
  const box = lab(t);
  claude(box, 30, 40, { at: NOW - 5 * MINUTE });
  assert.equal(claude(box, 30, 40, { at: NOW - 5 * MINUTE }), false, '闲置重画');
  assert.equal(claude(box, 30, 40, { at: NOW - 4 * MINUTE - 1000 }), false, '不到一分钟');
  assert.equal(claude(box, 30, 40, { at: NOW - MINUTE }), true);
  assert.equal(read(box).observedAt, NOW - MINUTE);
  assert.equal(claude(box, 30, 40, { at: NOW - 30_000 }), false);
});

test('旧数据重画和乱序写都盖不掉新数据', (t) => {
  const box = lab(t);
  claude(box, 30, 40);
  const before = fs.statSync(box.stored('c1')).mtimeMs;
  assert.equal(claude(box, 30, 40, { at: NOW - 30_000 }), false, '数值没变，离上次不到一分钟');
  assert.equal(claude(box, 10, 20, { at: NOW - 3600_000 }), false, '同一周期用得更少的是旧的');
  assert.equal(claude(box, 90, 90, { fiveReset: FIVE - 18000, weekReset: WEEK - 604800 }), false, '上个周期的是旧的');
  assert.equal(fs.statSync(box.stored('c1')).mtimeMs, before);
  assert.deepEqual(left(read(box)), [['five_hour', 70], ['week', 60]]);
  assert.equal(claude(box, 31, 40, { at: NOW }), true);
  assert.equal(read(box).observedAt, NOW, '一起确认过的窗口跟着更新时间');
});

test('闲置窗口第一次写进来也带着老时间，读的时候不算数', (t) => {
  const box = lab(t);
  assert.equal(claude(box, 10, 20, { at: NOW - 3600_000 }), true);
  assert.equal(read(box), null);
});

test('查不到回复时间就不记', (t) => {
  const box = lab(t);
  const env = { ...box.env, CLAUDE_CONFIG_DIR: box.home('c1') };
  const rate_limits = { five_hour: { used_percentage: 1, resets_at: FIVE } };
  assert.equal(record('claude', { rate_limits }, { env, now: NOW }), false);
  assert.equal(record('claude', { rate_limits, transcript_path: path.join(box.root, 'no.jsonl') }, { env, now: NOW }), false);
});

test('两个账号不串；分不清账号就不记', (t) => {
  const box = lab(t);
  claude(box, 10, 20);
  claude(box, 70, 80, { account: 'c2' });
  assert.deepEqual(left(read(box, 'c1')), [['five_hour', 90], ['week', 80]]);
  assert.deepEqual(left(read(box, 'c2')), [['five_hour', 30], ['week', 20]]);
  assert.equal(claude(box, 1, 1, { account: 'elsewhere' }), false);
  const input = { transcript_path: box.transcript(NOW), rate_limits: { five_hour: { used_percentage: 1, resets_at: FIVE } } };
  assert.equal(record('claude', input, { env: box.env, now: NOW }), false, '没带账号目录');
});

test('过了重置点、缺窗口、超龄、读不懂都不用', (t) => {
  const box = lab(t);
  claude(box, 10, 20, { fiveReset: (NOW + MINUTE) / 1000 });
  assert.ok(read(box));
  assert.equal(read(box, 'c1', 'claude', NOW + 2 * MINUTE), null, '过重置点');
  assert.equal(read(box, 'c1', 'claude', NOW + 10 * MINUTE), null, '超龄');
  claude(box, 10, undefined, { account: 'c2' });
  assert.equal(read(box, 'c2'), null, '缺周窗口');
  fs.writeFileSync(box.stored('c1'), '{坏');
  assert.equal(read(box), null);
  assert.equal(claude(box, 10, 20), true, '坏文件会被好读数换掉');
});

const agyInput = (box, account, quota, at = NOW - MINUTE) => ({
  transcript_path: box.transcript(at, path.join(box.home(account), 'antigravity-cli', 'brain', 'x')), quota,
});
const bucket = (fraction, seconds) => ({ remaining_fraction: fraction, reset_time: iso(seconds * 1000), reset_in_seconds: seconds - NOW / 1000 });

test('agy 按会话记录所在目录分账号，分组和周额度用完的样子同官方查询', (t) => {
  const box = lab(t);
  const quota = { 'gemini-5h': bucket(0.9, FIVE), 'gemini-weekly': bucket(0.25, WEEK),
    '3p-5h': { remaining_fraction: 1, disabled: true }, '3p-weekly': bucket(0, WEEK), 'other-weekly': bucket(0.5, WEEK) };
  assert.equal(record('agy', agyInput(box, 'g2', quota), { env: box.env, now: NOW }), true);
  assert.equal(fs.existsSync(box.stored('g1')), false);
  const reading = read(box, 'g2', 'agy');
  assert.deepEqual(reading.groups.map((g) => [g.label, g.windows.map((w) => [w.key, w.remainingPercent])]),
    [['Gemini', [['five_hour', 90], ['week', 25]]], ['Claude / GPT', [['week', 0]]]]);
  assert.deepEqual(reading.windows, []);
  const stray = { ...agyInput(box, 'g1', quota), transcript_path: box.transcript(NOW) };
  assert.equal(record('agy', stray, { env: box.env, now: NOW }), false, '记录不在任何账号目录下');
  delete quota['3p-weekly'];
  record('agy', agyInput(box, 'g1', quota), { env: box.env, now: NOW });
  assert.equal(read(box, 'g1', 'agy'), null, '缺一组的周额度');
});

test('agy 只给剩余秒数时不记，免得旧数据冒充新周期', (t) => {
  const box = lab(t);
  const quota = { 'gemini-5h': { remaining_fraction: 0.5, reset_in_seconds: 100 } };
  assert.equal(record('agy', agyInput(box, 'g1', quota), { env: box.env, now: NOW }), false);
});

test('codex：时间取会话记录里对得上的那条；对不上时只认亲眼看到的变化', (t) => {
  const box = lab(t);
  const env = { ...box.env, CODEX_HOME: box.home('x1') };
  const thread = '01a2a1dc-75fe-7ca3-925c-ce4323b00c34';
  const dir = path.join(box.home('x1'), 'sessions', '2026', '12', '23');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-x-${thread}.jsonl`), JSON.stringify({ timestamp: iso(NOW - 2 * MINUTE),
    payload: { rate_limits: { limit_id: 'codex', primary: { used_percent: 85, window_minutes: 10080, resets_at: WEEK } } } }) + '\n');
  const weekly = (used) => ({ used_percent: used, window_minutes: 10080, resets_at: WEEK });
  const send = (limits, live) => record('codex', { thread, live, limits }, { env, now: NOW });
  assert.equal(send([weekly(80)], false), false, '第一眼看到又对不上，不知道多旧');
  assert.equal(send([weekly(85)], false), true);
  assert.equal(read(box, 'x1', 'codex').observedAt, NOW - 2 * MINUTE);
  assert.deepEqual(left(read(box, 'x1', 'codex')), [['week', 15]]);
  const fiveHour = { used_percent: 10, window_minutes: 300, resets_at: FIVE };
  assert.equal(send([weekly(86), fiveHour], true), true);
  assert.deepEqual(left(read(box, 'x1', 'codex')), [['five_hour', 90], ['week', 14]]);
  assert.equal(record('codex', { thread, live: true, limits: [weekly(87)] }, { env, now: NOW + 1000 }), true);
  assert.deepEqual(left(read(box, 'x1', 'codex', NOW + 1000)), [['week', 13]], '套餐不再给 5 小时就去掉');
});

test('写不进去、管家配置坏了都只返回 false', (t) => {
  const box = lab(t);
  fs.writeFileSync(path.join(box.root, 'quota'), '这里本该是目录');
  assert.equal(claude(box, 10, 20), false);
  fs.writeFileSync(path.join(box.root, 'config.json'), '{坏');
  assert.equal(claude(box, 10, 20), false);
  assert.equal(read(box), null);
});

test('别的进程占着锁时直接放弃，不等', (t) => {
  const box = lab(t);
  fs.mkdirSync(path.dirname(box.stored('c1')), { recursive: true });
  fs.writeFileSync(`${box.stored('c1')}.lock`, '');
  assert.equal(claude(box, 10, 20, { now: Date.now() }), false);
});

test('命令行入口供 Python 用，没有任何输出', (t) => {
  const box = lab(t);
  const payload = JSON.stringify({ thread: 'none-thread', live: true, limits: [{ used_percent: 3, window_minutes: 10080, resets_at: Date.now() / 1000 + 3600 }] });
  const run = spawnSync(process.execPath, [MODULE, 'codex', payload],
    { env: { ...process.env, ...box.env, CODEX_HOME: box.home('x1'), AI_HOOK_SEEN_OFF: '', AGENT_CHECK_SELFTEST: '' }, encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout + run.stderr, '');
  assert.ok(fs.existsSync(box.stored('x1')));
});
