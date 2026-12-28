import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { launcherCall } from '../../src/launcher.mjs';

const isWindows = process.platform === 'win32';
const proxyNames = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'NODE_USE_ENV_PROXY', 'GLOBAL_AGENT_HTTP_PROXY', 'GLOBAL_AGENT_HTTPS_PROXY',
  'GLOBAL_AGENT_NO_PROXY']);
const inheritedAccountNames = new Set([
  'CODEX_HOME', 'CODEX_THREAD_ID', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN',
  'CODEX_SQLITE_HOME', 'CODEX_STATE_HOME', 'CODEX_AUTH_FILE', 'OPENAI_API_KEY',
  'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
  'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS',
  'KIMI_CODE_HOME',
  'BASH_ENV', 'ENV'
]);

export function accountEnv(account, base = process.env) {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => {
    const key = name.toUpperCase();
    return !proxyNames.has(key) && !inheritedAccountNames.has(key) &&
      !key.startsWith('HERDR_') && (!key.startsWith('HERDWARDEN_') || key === 'HERDWARDEN_WRITE_GUARD') && !key.startsWith('DISPATCH_');
  }));
  // The registry names each account's home. Home Codex loads proxies from its
  // .env. The agy wrapper supplies its own.
  return { ...env, ...account.env };
}

export function launcherCommand(config, account, args) {
  const env = { ...accountEnv(account), MSYS2_ARG_CONV_EXCL: '*' };
  // Only a bash script needs Git Bash. Plain "bash" on Windows may be WSL, so fall back to the Git install path.
  const bash = () => (isWindows ? config.gitBash || join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin', 'bash.exe') : 'bash');
  const call = launcherCall(account.launcher, [...(account.args ?? []), ...args], { env, bash, name: 'ai-pool' });
  return { command: call.file, args: call.args, env, options: call.options };
}

const maxOutput = 1024 * 1024;

function killTree(child) {
  if (!child.pid) return;
  if (isWindows) {
    const executable = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe');
    const result = spawnSync(executable, ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    if (result.status !== 0) child.kill('SIGKILL');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/**
 * 跑一条命令，收它的输出。complete(stdout) 说输出已经齐了就马上返回（early 是 true），不等它收尾退出；
 * 也不提前结束它，免得写坏它自己的文件。它真正退出时 exited 才完成，超时照样收掉。
 */
export function capture({ command, args, env, options, cwd, input, timeoutMs, onLine, complete }) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd, env, windowsHide: true, detached: !isWindows,
      stdio: ['pipe', 'pipe', 'pipe'], ...options
    });
    let stdout = '';
    let stderr = '';
    let line = '';
    let truncated = false;
    let timedOut = false;
    let launchError = false;
    let early = false;
    let left;
    const exited = new Promise(done => { left = done; });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (!onLine) {
        stdout = (stdout + chunk).slice(-maxOutput);
        if (complete && !early && complete(stdout)) {
          early = true;
          resolve({ code: null, signal: null, stdout, stderr, timedOut: false, launchError: false, early, exited });
        }
        return;
      }
      const parts = chunk.split('\n');
      line += parts[0];
      if (parts.length > 1) {
        if (!truncated && line.length <= maxOutput) onLine(line);
        for (const part of parts.slice(1, -1)) {
          if (part.length <= maxOutput) onLine(part);
        }
        line = parts.at(-1);
        truncated = false;
      }
      if (line.length > maxOutput) {
        line = '';
        truncated = true;
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-maxOutput);
    });
    child.on('error', () => { launchError = true; });
    child.stdin.on('error', () => {}); // a CLI may exit before reading stdin
    child.stdin.end(input);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // Exit even if a grandchild still holds redirected handles.
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (onLine && line && !truncated) onLine(line);
      left();
      resolve({ code, signal, stdout, stderr, timedOut, launchError });
    });
  });
}
