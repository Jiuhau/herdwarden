import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../src/config.mjs';
import { modeAt } from '../../src/schedule.mjs';
import { mergeQuotaAccounts } from './accounts.mjs';
import { readPool } from './state.mjs';

// Accounts and clients live in the account list named by the config. pool.json
// only adds quota tuning and another launcher for an account id.
const { reader } = loadConfig().registry;
const external = reader ? await import(pathToFileURL(reader).href) : null;

function parseAccounts(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const valid = item => item && ['id', 'client', 'home'].every(key => typeof item[key] === 'string' && item[key]);
  if (!Array.isArray(data?.accounts) || !data.accounts.every(valid)) throw new Error('accounts 每项要有 id、client、home');
  return data;
}

// Built-in reader: a broken list falls back to the last good copy, a missing
// one is simply empty.
function readAccounts(file) {
  try {
    return parseAccounts(file);
  } catch (error) {
    try { return parseAccounts(file + '.last-good'); } catch {}
    if (error.code === 'ENOENT') return { accounts: [] };
    throw new Error('账号名单读不了，改好再试：' + file);
  }
}

export function registryData() {
  const { registry } = loadConfig();
  const file = process.env.AGENTS_REGISTRY_FILE || registry.file;
  // When an account may be used is decided only by its dispatch and schedule in
  // this list. Nothing here or in the config may override them.
  return external ? external.loadRegistry(file).data : readAccounts(file);
}

export { modeAt };
export function mergeAccounts(tuning = [], data = registryData()) {
  return mergeQuotaAccounts(tuning, data);
}

export function loadPool(file, data) {
  const { config, original } = readPool(file);
  return { config: { ...config, accounts: mergeAccounts(config.accounts, data) }, tuning: config, original };
}

export const activeAccounts = (config, now = Date.now()) => config.accounts.filter(account => modeAt(account, now) !== 'off' && account.quotaSource);
// 采额度用：派活里「停用」只是不派，号照样要看额度。挑号派活仍用 activeAccounts。
export const quotaAccounts = config => config.accounts.filter(account => account.quotaSource);
