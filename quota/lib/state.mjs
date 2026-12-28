import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig } from '../../src/config.mjs';

import { keyOf, matchedLane, readBoard } from '../../src/dispatch-board.mjs';

const categories = ['dev', 'docs', 'reverse', 'ui', 'memory', 'emulator', 'general'];
const outcomes = new Map([
  ['done', 'completed'], ['policy_refusal', 'policy_refusal'], ['suspected_refusal', 'suspected_refusal'],
  ['technical_failure', 'technical_failure'], ['quota', 'quota_exhausted'],
  ['stuck', 'stuck'], ['refused', 'suspected_refusal'], ['dispatched', 'dispatched']
]);

export function routingCategory(value, board = null) {
  const key = keyOf(value);
  if (categories.includes(key)) return key;
  const lane = matchedLane(value, null, board);
  return lane ? (categories.includes(lane) ? lane : 'general') : key;
}

export function parseCategory(value = 'general') {
  const kind = categories.includes(keyOf(value)) ? keyOf(value) : routingCategory(value, readBoard().board);
  if (!categories.includes(kind)) throw new Error('--category 须为 ' + categories.join('、'));
  return kind;
}

export function recordOutcome(config, file, { account, category, outcome, source = 'manual', note, task }) {
  const accountId = config.accounts.find(item => item.id === account)?.id;
  if (!accountId) throw new Error('--account 须为 ' + config.accounts.map(item => item.id).join('、'));
  if (!outcomes.has(outcome)) throw new Error('--outcome 须为 ' + [...outcomes.keys()].join('、'));
  if (!['dispatch', 'report', 'manual'].includes(source)) throw new Error('--source 须为 dispatch、report 或 manual');
  const at = new Date().toISOString();
  appendRun(file, {
    startedAt: at, endedAt: at, accountId, category: parseCategory(category ?? ''),
    result: outcomes.get(outcome),
    refusalSnippet: ['policy_refusal', 'suspected_refusal', 'refused'].includes(outcome) ? note || null : null,
    tokens: null, source, ...(note ? { note } : {}), ...(task ? { task: resolve(task) } : {})
  });
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function dataPaths(env = process.env) {
  const directory = resolve(env.AI_POOL_DIR || loadConfig(env).paths.quota);
  return {
    pool: join(directory, 'pool.json'), ledger: join(directory, 'ledger.jsonl'),
    directory, quotaLatest: join(directory, 'quota-latest.json'), quotaState: join(directory, 'quota-state.json')
  };
}

export function readPool(file) {
  let original;
  try {
    original = readFileSync(file, 'utf8');
  } catch (error) {
    // pool.json only tunes accounts, so running without one is fine.
    if (error.code === 'ENOENT') return { config: { accounts: [] }, original: null };
    throw new Error('无法读取 pool.json');
  }
  const config = parseJson(original.replace(/^\uFEFF/, ''));
  const accounts = config?.accounts;
  if (!Array.isArray(accounts) || !accounts.every(a => a?.id) ||
      new Set(accounts.map(a => a.id)).size !== accounts.length) {
    throw new Error('pool.json 的 accounts 缺少有效配置或包含重复 ID');
  }
  return { config, original };
}

export function readLedger(file) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).map(parseJson).filter(row => row?.accountId);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error('无法读取 ledger.jsonl');
  }
}

export function appendRun(file, record) {
  // Keep each attempt in one O_APPEND write, including the line terminator.
  appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
}

function effectiveEvents(ledger) {
  const events = [];
  const tasks = new Map();
  for (const event of ledger) {
    if (!event.task) {
      events.push(event);
      continue;
    }
    const task = process.platform === 'win32' ? event.task.toLowerCase() : event.task;
    const key = JSON.stringify([event.accountId, event.category, task]);
    const previous = tasks.get(key);
    const observation = ['dispatched', 'stuck'].includes(event.result);
    if (!previous || !observation ||
        previous.result === 'dispatched' || previous.result === 'stuck' && event.result === 'stuck') {
      tasks.set(key, event);
    }
  }
  return [...events, ...tasks.values()];
}

export function summarizeLedger(ledger, { bySource = false, now = Date.now(), halfLifeDays = 30 } = {}) {
  const halfLife = (Number.isFinite(halfLifeDays) && halfLifeDays > 0 ? halfLifeDays : 30) * 86_400_000;
  const totals = new Map();
  for (const event of effectiveEvents(ledger)) {
    const source = event.source ?? 'run';
    const key = JSON.stringify([event.accountId, event.category, bySource ? source : null]);
    let row = totals.get(key);
    if (!row) {
      row = {
        accountId: event.accountId, category: event.category,
        ...(bySource ? { source } : {}), attempts: 0, decided: 0, refused: 0,
        suspected: 0, technical: 0, quota: 0, weightedDecided: 0, weightedRefused: 0
      };
      totals.set(key, row);
    }
    row.attempts++;
    const result = event.result;
    if (result === 'technical_failure' || result === 'timeout') row.technical++;
    if (result === 'quota_exhausted') row.quota++;
    if (result === 'suspected_refusal' || result === 'refused') row.suspected++;
    if (result !== 'policy_refusal' && result !== 'completed') continue;
    const at = Date.parse(event.endedAt ?? event.startedAt);
    const weight = Number.isFinite(at) ? Math.pow(0.5, Math.max(0, now - at) / halfLife) : 0;
    row.decided++;
    row.weightedDecided += weight;
    if (result === 'policy_refusal') {
      row.refused++;
      row.weightedRefused += weight;
    }
  }
  return [...totals.values()].map(row => ({ ...row,
    refusalRate: row.weightedDecided > 0 ? row.weightedRefused / row.weightedDecided : null }));
}
