// 只比较影响进程启动的输入。对外只给变动类别和账号，不传环境值。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildConfig, checkInstall, checkLeftover } from './paseo-config.mjs';
import { launchCommand } from './accounts.mjs';
import { CODE, LOCKFILE } from './fingerprint.mjs';
import { PYTHON } from './host.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = file => createHash('sha256').update(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')).digest('hex');
const root = path.join(import.meta.dirname, '..');

export function manifest(s, accounts, data, env = process.env) {
  const vars = Object.fromEntries(Object.entries(env).map(([k,v]) => [k.toUpperCase(),v]));
  const config = buildConfig(s, accounts, data), entries = {};
  for (const item of accounts) {
    const file = launchCommand(item).at(-1);
    const launcher = path.join(s.launchers, item.client + '-launcher.ps1');
    entries[item.id] = hash([item.client, item.route, item.home, item.command, config.agents.providers[item.id],
      digest(file), fs.existsSync(launcher) ? digest(launcher) : null]);
    delete config.agents.providers[item.id];
  }
  return {
    version: s.paseoVersion, protocol: 1, entries,
    installation: hash([s.paseoDir, digest(path.join(root, LOCKFILE)), checkInstall(s)]),
    environment: hash([process.version, process.execPath, PYTHON, s.data, s.daemonPath, vars.PATH, vars.SYSTEMROOT, vars.USERPROFILE]),
    config: hash(config),
    code: hash(CODE.map(file => digest(path.join(root, file)))),
  };
}

export function compare(s, current, accounts, data, env) {
  const target = manifest(s, accounts, data, env);
  const bad = [...checkInstall(s), ...checkLeftover(s, accounts)];
  const reasons = Object.keys(target).filter(k => k !== 'entries' && target[k] !== current[k]);
  const changed = [...new Set([...Object.keys(current.entries), ...Object.keys(target.entries)])]
    .filter(id => current.entries[id] !== target.entries[id]);
  return { running: current.version, target: target.version, reasons, changed, bad,
    action: bad.length ? 'blocked' : reasons.length || changed.length ? 'drain' : 'restart' };
}
