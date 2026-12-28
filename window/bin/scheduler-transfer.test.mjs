import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { schedulerTaskCount, transferTasks } from './scheduler-transfer.mjs';

// 用真的子进程跑一个假命令行，验证参数、失败、超时三种情况都不抛错。
test('转归属：成功带回数量，没在跑、没装、超时、乱输出都只说原因', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (body) => { const f = path.join(dir, 'cli.mjs'); fs.writeFileSync(f, body); return { cli: f, timeout: 3000 }; };
  const move = { from: 'old', to: 'new', toName: '续2·主窗', toClient: 'codex' };
  const echo = cli("const a=process.argv.slice(2);console.log(JSON.stringify(a.join('|')==='transfer|--from|old|--to|new|--to-name|续2·主窗|--to-client|codex|--json'?{moved:3,unread:1}:a[0]==='list'?[{},{}]:{ok:false,error:{message:a.join('|')}}))");
  assert.deepEqual(transferTasks(move, echo), { state: 'moved', moved: 3, unread: 1 });
  assert.equal(schedulerTaskCount('old', echo), 2);
  const down = cli("console.log(JSON.stringify({ok:false,error:{code:'DOWN',message:'调度程序没在跑，先跑 start'}}));process.exitCode=1");
  assert.deepEqual(transferTasks(move, down), { state: 'skipped', reason: '调度程序没在跑，先跑 start' });
  assert.equal(schedulerTaskCount('old', down), 0);
  assert.equal(transferTasks(move, cli("console.log('oops')")).state, 'skipped');
  assert.equal(transferTasks(move, { ...cli('setTimeout(()=>{},20000)'), timeout: 500 }).reason, '调度程序没响应');
  assert.equal(transferTasks(move, { cli: path.join(dir, 'none.mjs') }).reason, '没装调度程序');
  assert.equal(transferTasks({ from: 'x', to: 'x' }, echo).state, 'skipped');
});
