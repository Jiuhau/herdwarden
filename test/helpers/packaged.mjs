// 从仓库的一份拷贝出包、解开、装到临时用户目录。真仓库和真用户目录都不碰。
// 拷贝一个测试文件只做一次，每条测试开头还原到第一个提交。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { pack } from '../../scripts/pack.mjs';
import { stopGateway } from '../../src/supervisor.mjs';

export const REPO = fileURLToPath(new URL('../..', import.meta.url));
const COPIED = ['src', 'bin', 'launcher', 'shim', 'quota', 'scheduler', 'window', 'console-plugin', 'scripts', 'package.json', 'README.md', 'README.en.md', 'README.ja.md', 'install.md', 'docs', 'LICENSE', '.gitattributes', '.gitignore'];
const SYSTEM = process.env.SystemRoot || 'C:\\Windows';

/** 不和默认的 6801、6802、6840 撞。 */
export const randomPort = () => randomInt(20000, 48000);
const quiet = { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
const gitIn = (repo) => (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], quiet);

let copy = null;
function freshRepo() {
  if (copy && fs.existsSync(copy.repo)) {
    const git = gitIn(copy.repo);
    git('reset', '-q', '--hard', copy.base); git('clean', '-qfd');
    return copy.repo;
  }
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'herdr 安装源-'))), repo = path.join(dir, 'repo'), git = gitIn(repo);
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  fs.mkdirSync(repo);
  for (const name of COPIED) if (fs.existsSync(path.join(REPO, name))) fs.cpSync(path.join(REPO, name), path.join(repo, name), { recursive: true, filter: (from) => !/[\\/](?:build|dist|logs|\.tmp|node_modules|__pycache__)$/.test(from) });
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', '1');
  copy = { repo, base: git('rev-parse', 'HEAD').trim() };
  return repo;
}

export function packaged(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'herdr 安装-'))), at = (...parts) => path.join(root, ...parts);
  const repo = freshRepo(), git = gitIn(repo), user = at('user'), local = at('user', 'AppData', 'Local'), roaming = at('user', 'AppData', 'Roaming'), temp = at('temp'), bin = at('bin');
  for (const dir of [local, roaming, temp, bin]) fs.mkdirSync(dir, { recursive: true });

  const keep = ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'WINDIR', 'ProgramFiles', 'ProgramData', 'NODE_TEST_CONTEXT', 'HERDWARDEN_WRITE_GUARD'].filter((k) => process.env[k]);
  const env = { ...Object.fromEntries(keep.map((k) => [k, process.env[k]])), USERPROFILE: user, HOME: user, LOCALAPPDATA: local, APPDATA: roaming, TEMP: temp, TMP: temp,
    PATH: [bin, path.dirname(process.execPath), path.join(SYSTEM, 'System32'), SYSTEM].join(';') };
  const target = path.join(local, 'Programs', 'Herdwarden'), home = path.join(local, 'Herdwarden'), pointer = path.join(home, 'location.json');
  const children = new Set(), cleanups = [];
  t.after(async () => {
    for (const clean of cleanups) await clean();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((done) => child.once('exit', done)); }
    await stopGateway(at('herdr.sock'), { ...env, HERDWARDEN_HOME: home }).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  const pagePort = randomPort();
  let packs = 0;
  /** 改几个文件提交一次。files 是 { 名字: 内容 }，内容是函数就拿原文去改。 */
  const commit = (files) => {
    for (const [name, value] of Object.entries(files)) {
      const file = path.join(repo, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof value === 'function' ? value(fs.readFileSync(file, 'utf8')) : value);
    }
    git('add', '-A'); git('commit', '-qm', Object.keys(files).join(' '));
  };
  /** 数据目录里写一份配置：调度和 Paseo 用随机端口。要起页面接口、调度的先调用它，不写就是默认端口，正式的也在那上面。 */
  const ports = (extra = {}) => {
    const config = { ...extra, scheduler: { apiPort: randomPort(), paseoPort: randomPort(), ...extra.scheduler } };
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
    return config.scheduler;
  };
  /** 出包并解开，返回 { dir, version, file, … }。扫描换成假的，它另有测试。页面端口随机。 */
  const release = (options = {}) => {
    const done = pack({ repo, out: at('dist'), check: () => '', port: pagePort, ...options }), dir = at('unpacked', String(++packs));
    fs.mkdirSync(dir, { recursive: true });
    execFileSync(path.join(SYSTEM, 'System32', 'tar.exe'), ['-xf', done.file, '-C', dir], { windowsHide: true });
    return { ...done, dir };
  };
  const node = (args, extra = {}) => spawnSync(process.execPath, ['--no-warnings', ...args], { encoding: 'utf8', windowsHide: true, env: { ...env, ...extra }, cwd: temp, timeout: 120_000 });
  const run = (dir, name, ...args) => node([path.join(dir, 'scripts', `${name}.mjs`), ...args]);
  const ok = (dir, name, ...args) => { const r = run(dir, name, ...args); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };
  /** 从安装目录起一个常驻进程，等它说第一句话。 */
  const spawnFrom = async (file, args = [], extra = {}) => {
    const child = spawn(process.execPath, ['--no-warnings', path.join(target, ...file.split('/')), ...args], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: { ...env, ...extra } });
    children.add(child);
    await Promise.race([new Promise((done) => child.stdout.once('data', done)), delay(3000)]);
    return child;
  };
  return { root, at, repo, user, local, bin, env, target, home, pointer, git, commit, ports, release, node, run, ok, spawnFrom, cleanup: (clean) => cleanups.push(clean) };
}
