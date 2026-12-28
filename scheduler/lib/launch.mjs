// 只负责把底座放到后台。启动器先退出，之后守护树整体退出也不影响底座。
import { spawn } from 'node:child_process';
import path from 'node:path';

const child = spawn(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '../runtime.mjs')], {
  detached: true, windowsHide: true, stdio: ['ignore', 2, 2],
});
child.on('error', () => { process.exitCode = 1; });
child.on('spawn', () => { console.log(child.pid); child.unref(); });
