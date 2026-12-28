// Codex app-server owns title persistence. Do not edit the session index or inject
// into an active composer. Use stdio and never send a turn or start another thread.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { currentHome } from './agents-registry.mjs';
import { codexPackage } from '../lib/settings.mjs';

export function setCodexTitle(name, identity, env = process.env) {
  if (!identity?.sessionId || env.CODEX_THREAD_ID !== identity.sessionId) throw Error('Codex 原生会话或档案未核验');
  // Codex normally runs without exporting CODEX_HOME. Keep an explicit override,
  // otherwise use the registered default account.
  const codexHome = currentHome('codex', { env });
  let cli = 'codex';
  if (process.platform === 'win32') {
    try {
      const root = codexPackage();
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const target = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
      cli = path.join(path.dirname(createRequire(root).resolve(`@openai/codex-win32-${arch}/package.json`)), 'vendor', target, 'bin', 'codex.exe');
      if (!fs.existsSync(cli)) throw Error('missing');
    } catch { throw Error('找不到本机 Codex 原生 app-server 入口'); }
  }
  const proc = spawn(cli, ['app-server', '--listen', 'stdio://'], {
    env: { ...env, CODEX_HOME: codexHome }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  return new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: proc.stdout });
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      proc.stdin.end();
      if (error) proc.kill();
      else setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 1000).unref();
      error ? reject(error) : resolve();
    };
    const send = (msg) => proc.stdin.write(JSON.stringify(msg) + '\n');
    const timer = setTimeout(() => finish(Error('Codex 原生命名请求超时')), 8000);
    proc.on('error', () => finish(Error('不能启动 Codex 原生命名服务')));
    proc.on('exit', () => finish(Error('Codex 原生命名服务提前退出')));
    proc.stdin.on('error', () => finish(Error('Codex 原生命名服务连接中断')));
    lines.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (![1, 2].includes(msg.id)) return;
      if (msg.error) return finish(Error(`Codex 原生命名失败（${msg.error.code}）`));
      if (msg.id === 2) return finish();
      send({ method: 'initialized' });
      send({ id: 2, method: 'thread/name/set', params: { threadId: identity.sessionId, name } });
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'window-name', version: '1.0.0' } } });
  });
}
