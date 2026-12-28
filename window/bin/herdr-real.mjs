// 公共脚本取真正的 Herdr 程序和地址，只从这里取。
//   const h = realHerdr(env);          spawnSync(h.bin, args, { env: h.env })
//   const h = realHerdr(env, 'herdr')  没设 HERDR_BIN_PATH 时用第二个参数
// AI 进程接上 Herdwarden后，HERDR_* 指向网关和薄命令，由管家找回真的。
// 其他情况（没接管家、管家没装、加载或取值失败）原样返回传进来的程序和 env，同一个对象，要改先复制。
// 本模块会被 AI 钩子引用，不改 process.env。独立脚本要整个进程都换，用 herdr-real-entry.mjs。
import { createRequire } from 'node:module';
import { readPointer } from '../../src/pointer.mjs';

const SHIM = /[\\/]build[\\/]shim(?:[\\/;]|$)/i;

function managed(env) {
  return Boolean(env.HERDWARDEN_GATEWAY || env.HERDWARDEN_SOCKET || env.HERDWARDEN_BIN)
    || /[\\/]gateway\.sock$/i.test(env.HERDR_SOCKET_PATH || '')
    || SHIM.test(env.HERDR_BIN_PATH || env.PATH || env.Path || '');
}

/** { bin, env, managed }：managed 为真时 bin 和 env 已换成真的，两个要一起用。 */
export function realHerdr(env = process.env, fallback) {
  const bin = env.HERDR_BIN_PATH || (fallback ?? env.HERDR_BIN_PATH);
  const same = { bin, env, managed: false };
  // 没有程序可用的调用方，本来就当作不在 Herdr 里，不替它找
  if (!bin || !managed(env)) return same;
  try {
    const { install } = readPointer();
    const real = createRequire(import.meta.url)(install + '/src/channel.mjs').realHerdr(env);
    return real.bin && real.socket ? { bin: real.bin, env: real.env, managed: true } : same;
  } catch { return same; }
}
