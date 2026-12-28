// 测试用的临时目录：名字带上建它的进程号，正常结束、被 Ctrl+C 打断都由这个进程自己清；
// 整个进程被强行结束时来不及清，下一次开跑先把「建它的进程已经不在」和一天以前的清掉。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY = 86_400_000;
const NAME = /^sched-(?:(?:home|native|fifth)-)?(?:(\d+)-)?[A-Za-z0-9]{6}$/;
const mine = new Set();

const real = (file) => { try { return fs.realpathSync.native(file); } catch { return path.resolve(file); } };
/** 是不是在系统临时目录里。 */
export const inTemp = (file) => real(file).toLowerCase().startsWith(real(os.tmpdir()).toLowerCase() + path.sep);

/** kind：home、native、fifth，环境目录不写。 */
export function tempDir(kind = '') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `sched-${kind && kind + '-'}${process.pid}-`)));
  mine.add(dir);
  return dir;
}

/** 删一个目录。Windows 刚退出的程序可能还锁着它，rmSync 的根目录 EPERM 不一定会内建重试。 */
export function drop(dir, attempts = 10) {
  for (let attempt = 0; ; attempt++) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); mine.delete(dir); return; }
    catch (error) {
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** 上次没清完的底座还在跑就请它停。实例编号按这个目录自己算，连接文件里写的是别处的底座就对不上，不连。 */
async function stopBase(dir) {
  const data = path.join(dir, 'data');
  if (!fs.existsSync(path.join(data, 'runtime', 'connection.json'))) return;
  const { RuntimeClient } = await import('../lib/runtime-client.mjs'), { loadSettings } = await import('../lib/settings.mjs');
  const client = new RuntimeClient({ data, instance: loadSettings({ data }).instance });
  client.patience = { attach: 3000, call: 10_000 };
  await client.start({ launch: false });
  await client.stop();
}

/** 清掉以前的测试留下的。清不掉的留给下一次，不影响这次测试。返回清掉的目录名。 */
export async function sweep(now = Date.now()) {
  const gone = [];
  for (const name of fs.readdirSync(os.tmpdir())) {
    const owner = NAME.exec(name)?.[1], dir = path.join(os.tmpdir(), name);
    if (!NAME.test(name)) continue;
    try {
      if (now - fs.statSync(dir).mtimeMs <= DAY && (!owner || running(Number(owner)))) continue;
      await stopBase(fs.realpathSync.native(dir)).catch(() => {});
      drop(dir, 0);
      gone.push(name);
    } catch {}
  }
  return gone;
}

process.on('exit', () => { for (const dir of mine) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } });
// 退出时才清得到，所以收到打断先正常退出
for (const signal of ['SIGINT', 'SIGBREAK', 'SIGHUP', 'SIGTERM']) process.once(signal, () => process.exit(130));
