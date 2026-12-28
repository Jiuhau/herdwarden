// 跑一段 Windows PowerShell（系统自带的 5.1）取输出。用绝对路径，不靠 PATH。
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const PROGRAM = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function powershell(script, env = {}) {
  return execFileSync(PROGRAM, ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" + script],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PSModulePath: undefined, ...env } });
}
