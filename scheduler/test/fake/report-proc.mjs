// 假客户端跑的「命令」：把自己落在哪儿写成一份报告，再挂住不退，让用例查作业对象和收尾。
// 报告里的就是任务外壳该给的：低于正常的优先级、完整 PATH、父进程是谁。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const out = process.argv[2];
const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
fs.writeFileSync(out + '.tmp', JSON.stringify({
  pid: process.pid, ppid: process.ppid, priority: os.getPriority(),
  pathCount: dirs.length, hasNode: dirs.some((d) => fs.existsSync(path.join(d, 'node.exe'))),
}));
fs.renameSync(out + '.tmp', out);
setTimeout(() => {}, 600_000);
