#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.mjs';
import { collectQuotas, RECENT_LIMIT, refreshQuotas } from './lib/quota.mjs';
import { pickAccounts } from './lib/pick.mjs';
import { activeAccounts, loadPool, quotaAccounts } from './lib/registry.mjs';
import { redact } from './lib/redact.mjs';
import { dataPaths, parseCategory, readLedger, recordOutcome, summarizeLedger } from './lib/state.mjs';
import { storedQuotaRows } from './lib/stored.mjs';
import { createQuotaBook } from '../src/selection.mjs';

const usage = [
  'ai-pool quota [--json] [--fresh]',
  'ai-pool snapshot [--stored | --fresh] [--login]（逐行 JSON，账号更新时输出完整一行）',
  'ai-pool pick [--category 类别] [--tool 客户端] [--json] [--fresh]',
  'ai-pool record --account 号id --category 类别 --outcome done|policy_refusal|suspected_refusal|technical_failure|quota|stuck|dispatched [--source dispatch|report|manual] [--note 说明] [--task 路径]',
  'ai-pool stats'
].join('\n');

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function formatWindow(name, window) {
  if (window.status === 'unknown') return name + ' 未知';
  if (window.status === 'unlimited') return name + ' 无限制';
  return name + ' 已用 ' + window.usedPercent + '%，剩 ' + window.remainingPercent + '%' +
    (window.resetsAt ? '，重置 ' + window.resetsAt + (window.resetPassed ? '（已过）' : '') : '');
}

function printQuota(quotas) {
  for (const row of quotas) {
    const status = row.available ? (row.reason ? '可用（' + row.reason + '）' : '可用')
      : '不可用（' + row.reason + '）';
    console.log([row.id, formatWindow('5h', row.fiveHour), formatWindow(row.longPeriod === 'month' ? '月度' : '周', row.weekly),
      status, row.source].join(' | '));
  }
}

function printPick(ranked, json) {
  if (json) printJson({ selected: ranked[0] ?? null, alternatives: ranked.slice(1) });
  else if (ranked.length) {
    console.log(ranked[0].id + ' | ' + ranked[0].reason);
    console.log('候补 ' + (ranked.slice(1).map(row => row.id).join(' → ') || '无'));
  } else console.log('没有满足条件的账号');
}

function printStats(ledger, config) {
  const options = { now: Date.now(), halfLifeDays: config.selection?.refusalHalfLifeDays };
  const rows = [...summarizeLedger(ledger, options), ...summarizeLedger(ledger, { ...options, bySource: true })]
    .sort((a, b) => a.accountId.localeCompare(b.accountId) ||
      (a.category ?? '').localeCompare(b.category ?? '') || (a.source ?? '').localeCompare(b.source ?? ''));
  console.log('账号\t类别\t来源\t次数\t已判定\t政策拒绝\t疑似拒绝\t技术故障\t额度耗尽\t衰减拒绝率');
  for (const row of rows) {
    console.log([row.accountId, row.category?.replace(/[\t\r\n]/g, ' '), row.source ?? '全部', row.attempts,
      row.decided, row.refused, row.suspected, row.technical, row.quota,
      row.refusalRate === null ? '—' : (100 * row.refusalRate).toFixed(1) + '%'].join('\t'));
  }
}

const categoryOption = { type: 'string' };
const quotaOptions = { json: { type: 'boolean' }, fresh: { type: 'boolean' } };
async function main([command, ...args]) {
  if (!command || command === '--help' || command === '-h') {
    console.log(usage);
    return 0;
  }
  if (!['quota', 'snapshot', 'pick', 'record', 'stats'].includes(command)) {
    throw new Error('未知命令，运行 ai-pool --help 查看用法');
  }
  const settings = loadConfig();
  if (settings.warnings.length) console.error('ai-pool | ' + settings.warnings.join('；'));
  const paths = dataPaths();
  if (command === 'snapshot') {
    const { values } = parseArgs({ args, options: {
      fresh: quotaOptions.fresh, stored: { type: 'boolean' }, login: { type: 'boolean' }
    } });
    const printRow = row => console.log(JSON.stringify(row));
    if (values.stored) {
      if (values.fresh || values.login) throw new Error('--stored 要单独使用');
      Object.values(storedQuotaRows(paths)).forEach(printRow);
      return 0;
    }
    const { config } = loadPool(paths.pool);
    await refreshQuotas(config, readLedger(paths.ledger), {
      accounts: quotaAccounts(config), paths, fresh: values.fresh, withLogin: true,
      forceLogin: values.login, refresh: settings.quotaRefresh, manual: values.fresh,
      onAccount: ({ id, entry, login, verificationUrl }) => printRow({ id, quota: entry, login, verificationUrl })
    });
    return 0;
  }
  const { config } = loadPool(paths.pool);
  if (command === 'record') {
    const options = Object.fromEntries(['account', 'category', 'outcome', 'source', 'note', 'task']
      .map(name => [name, { type: 'string' }]));
    const { values } = parseArgs({ args, options });
    const note = values.note && redact(values.note).replace(/\s+/g, ' ').trim().slice(0, 200);
    recordOutcome(config, paths.ledger, { ...values, note });
    return 0;
  }
  const ledger = readLedger(paths.ledger);
  if (command === 'stats') {
    parseArgs({ args });
    printStats(ledger, config);
    return 0;
  }
  const { values } = parseArgs({
    args, options: command === 'quota' ? quotaOptions :
      { ...quotaOptions, category: categoryOption, tool: { type: 'string' } }
  });
  const tools = [...new Set(config.accounts.map(account => account.tool))];
  if (values.tool && !tools.includes(values.tool)) throw new Error('--tool 须为 ' + tools.join('、'));
  const category = parseCategory(values.category);
  const accounts = (command === 'quota' ? quotaAccounts : activeAccounts)(config).filter(account => !values.tool || account.tool === values.tool);
  const quotas = await collectQuotas(config, ledger, {
    accounts, paths, fresh: values.fresh
  });
  if (command === 'quota') {
    if (values.json) printJson(quotas);
    else printQuota(quotas);
    return 0;
  }
  // 读数已经写进结果文件，怎么判和后台派活、独立窗口一样都从那里看；线路通不通用刚查到的
  const lines = new Map(quotas.map(row => [row.id, row.line])), limited = new Set(quotas.filter(row => row.reason === RECENT_LIMIT).map(row => row.id));
  const ranked = pickAccounts(config.accounts, createQuotaBook(paths.quotaLatest)(), { category, line: account => lines.get(account.id) ?? null,
    limited: id => limited.has(id) })
    .filter(row => lines.has(row.id));
  printPick(ranked, values.json);
  return ranked.length ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // Do not forward exception internals from child processes or network requests.
  const message = error.code && error.code !== 'ERR_PARSE_ARGS_UNKNOWN_OPTION' &&
      error.code !== 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && error.code !== 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL'
    ? '操作失败（' + error.code + '）' : error.message;
  console.error('ai-pool | ' + message);
  process.exitCode = 2;
}
