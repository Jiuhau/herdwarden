// 模拟器公用的那个服务要先在作业对象外面立着。否则任务里的命令会自己拉起一个，停任务时又把它带走。
// 只在端口没人听的时候，调本机的正规入口去拉，不直接碰设备程序。
import net from 'node:net';
import { execFile } from 'node:child_process';

const open = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port, timeout: 1000 });
  const end = (v) => { s.destroy(); resolve(v); };
  s.once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(false));
});

export async function ensureDeviceServer({ deviceServer: d }, log = () => {}) {
  if (!d || await open(d.port)) return true;
  await new Promise((r) => execFile('cmd.exe', ['/d', '/c', ...d.ensure], { timeout: 40_000, windowsHide: true }, () => r()));
  const ok = await open(d.port);
  if (!ok) log('模拟器公用服务没拉起来，任务里用到时可能会自己拉一个');
  return ok;
}
