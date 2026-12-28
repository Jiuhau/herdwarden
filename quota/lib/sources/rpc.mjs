import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export function planName(name) {
  return typeof name === 'string' && /^[\p{L}\p{N} ._+-]{1,38}$/u.test(name.trim()) ? name.trim() : null;
}

function killOwnedChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe');
    const result = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 3000, stdio: 'ignore' });
    if (result.status === 0) return;
  }
  child.kill();
}

// Runs a client that speaks one JSON object per line, then closes its stdin.
// Always waits for our own child tree to go away before resolving.
export function jsonChild(command, { timeoutMs, initialize, onMessage, fallback }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command.command, command.args, {
        cwd: command.cwd, env: command.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], ...command.options
      });
    } catch { resolve(fallback()); return; }
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    const timer = setTimeout(() => finish(fallback()), timeoutMs);
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      const exited = child.exitCode !== null || child.signalCode !== null || !child.pid;
      if (exited) { resolve(result); return; }
      const cleanup = setTimeout(() => killOwnedChild(child), 800);
      child.once('exit', () => { clearTimeout(cleanup); resolve(result); });
    }
    const send = message => {
      if (!settled && child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    };
    lines.on('line', line => {
      if (settled || line.length > 131_072) return;
      let value;
      try { value = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { return; }
      try { onMessage(value, { send, finish }); } catch { finish(fallback()); }
    });
    child.on('error', () => finish(fallback()));
    child.on('exit', () => finish(fallback()));
    child.stdin.on('error', () => finish(fallback()));
    if (initialize) send({ id: 1, method: 'initialize', params: initialize });
  });
}
