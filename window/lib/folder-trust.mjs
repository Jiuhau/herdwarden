// 目录信任。开窗前看目标账号信不信任这个目录；有依据才把这一条带过去，没依据什么都不写，
// 客户端照常弹提示、等人点（见 startup-guard.mjs）。只管目录信任，权限、登录、付费、条款一律不碰。
//
// 默认只认三种依据：同一家某个账号已经信任过同一个目录；window.json 里写了 projects，目录是它下面的项目
// （含该项目的工作树和子目录）；调用方说这是用户本次亲自指定的目录。父目录被信任不算依据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountHome, accountsOf } from '../bin/agents-registry.mjs';
import { settingsFile, SETTINGS } from './settings.mjs';
import { agentOf, unsupported } from '../../src/agents/index.mjs';
import { fold } from '../../src/agents/common.mjs';


/** 客户端进程看到的写法：绝对路径、盘符大写，大小写照磁盘上的。联接目录不展开。 */
export function canonical(dir) {
  let full = path.resolve(dir);
  try { const real = fs.realpathSync.native(full); if (real.toLowerCase() === full.toLowerCase()) full = real; } catch { /* 目录还不在就照给的写 */ }
  return full.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

/** git 主仓库根；工作树算到主仓库上。不在仓库里返回 null。 */
export function gitRoot(dir) {
  for (let at = canonical(dir); ; at = path.dirname(at)) {
    const dot = path.join(at, '.git');
    let stat;
    try { stat = fs.statSync(dot); } catch { stat = null; }
    if (stat?.isDirectory()) return at;
    if (stat?.isFile()) {
      try {
        const gitdir = path.resolve(at, fs.readFileSync(dot, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)[1]);
        const common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim());
        if (path.basename(common) === '.git') return canonical(path.dirname(common));
      } catch { /* 子模块没有 commondir，按它自己算 */ }
      return at;
    }
    if (path.dirname(at) === at) return null;
  }
}

// 盘根、用户主目录和主目录的上层，任何依据都不写。
function tooBroad(dir, home = os.homedir()) {
  const at = fold(dir);
  return path.dirname(path.resolve(dir)) === path.resolve(dir) || (fold(home) + '/').startsWith(at.replace(/\/$/, '') + '/');
}

// 每家怎么记信任、按哪个目录查，写在各自的适配器里（src/agents 的 trust）。

// 只认 window.json 里明写的 projects，缺省值不算登记过。
function registeredRoot() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, '')).projects === undefined ? null : SETTINGS.projects; }
  catch { return null; }
}

/**
 * 返回 { state, dir, basis?, reason? }。state：already 本来就信任；carried 这次带过去（write=false 时是“可以带”）；
 * none 没有依据或不该带；failed 有依据但没写成。后两种都照常开窗，弹提示就等人点。
 */
export function carryTrust({ kind, accountId, dir, userDirs = [], write = true, trustAll = SETTINGS.trustAllFolders, projects = registeredRoot(), registry, home = os.homedir() }) {
  const client = agentOf(kind).trust;
  const cwd = canonical(dir), root = gitRoot(cwd);
  if (!client) return { state: 'none', dir: cwd, reason: unsupported(kind, '目录信任') };
  const repo = root && !tooBroad(root, home) ? root : null;
  const lookup = client.byRepo && repo ? repo : cwd;
  const candidates = [...new Set([lookup, cwd, repo].filter(Boolean))];
  try {
    const options = registry ? { registry, home } : { home };
    const accounts = accountsOf(kind, registry);
    const own = accounts.find((item) => item.id === accountId);
    if (!own) return { state: 'none', dir: lookup, reason: '账号没登记' };
    const location = (item) => {
      const homeDir = accountHome(item, options);
      return { id: item.id, home: homeDir, file: client.file?.(homeDir, { userHome: home, env: item.env }) };
    };
    const target = location(own);
    // 有的客户端自己会依次查本目录和仓库根，任何一个记着信任就不弹。
    const asked = client.askAll ? candidates : [lookup];
    const mine = candidates.map((at) => client.state(target.home, at, target));
    if (mine.some((state) => state.denied)) return { state: 'none', dir: lookup, reason: '目标账号明确标为不信任' };
    if (asked.some((at) => { const state = client.state(target.home, at, { ...target, inherit: true }); return state.trusted && state.exact !== false; })) return { state: 'already', dir: lookup };
    if (tooBroad(cwd, home) || tooBroad(lookup, home)) return { state: 'none', dir: lookup, reason: '主目录和盘根不代为信任' };

    const others = accounts.map(location);
    const stateOf = (item, at) => { try { return client.state(item.home, at, item); } catch { return {}; } };
    if (others.some((item) => candidates.some((at) => stateOf(item, at).denied))) return { state: 'none', dir: lookup, reason: '有账号明确标为不信任' };
    // 没另外写的只认要查的那一条
    const proofs = client.proofs?.({ cwd, repo }).filter(Boolean) ?? [lookup];
    let chosen = null, basis = null;
    for (const at of proofs) {
      const from = others.find((item) => stateOf(item, at).trusted);
      if (from) { chosen = client.writeOwn ? cwd : at; basis = `账号 ${from.id} 已信任`; break; }
    }
    const project = repo ?? cwd;
    if (!chosen && projects && fold(path.dirname(project)) === fold(projects)) { chosen = lookup; basis = '项目目录'; }
    if (!chosen && userDirs.some((item) => fold(item) === fold(cwd))) { chosen = lookup; basis = '用户本次指定'; }
    if (!chosen && trustAll === true) {
      chosen = client.writeOwn ? cwd : lookup;
      basis = '已开启默认信任目录';
    }
    if (!chosen) return { state: 'none', dir: lookup, reason: '没有信任过的依据' };
    if (write) client.write(target.home, chosen, { ...target, repo });
    return { state: 'carried', dir: chosen, basis };
  } catch (e) {
    return { state: 'failed', dir: lookup, reason: e.code || e.message };
  }
}

export const describeTrust = (result) => result.state === 'already' ? '目录已信任'
  : result.state === 'carried' ? `目录信任已带过去（${result.basis}）` : `目录没有带信任（${result.reason}），弹提示就等人点`;
