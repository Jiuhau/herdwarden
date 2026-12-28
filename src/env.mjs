// AI 进程该带的环境。四家启动入口都用这一份。
import path from 'node:path';
import { SHIM_DIR, envKey, gatewayFor, isShimDir, realHerdr } from './channel.mjs';

/**
 * 算出要设的变量和还原用的旧值，不改传进来的 env，也不启动任何东西。
 * 在已经设过的环境里再算一次，结果一样，PATH 不会越加越长。
 * 不看在不在 Herdr 面板里：后台任务不设的话，命令会落到用户正在用的 Herdr。
 */
export function managedEnv(env = process.env, { shimDir = SHIM_DIR } = {}) {
  const real = realHerdr(env), gateway = gatewayFor(real.socket, env).socket;
  const others = (env[envKey(env, 'PATH')] ?? '').split(path.delimiter)
    .filter((dir) => path.resolve(dir || '.').toLowerCase() !== shimDir.toLowerCase() && !isShimDir(dir));
  const set = {
    PATH: [shimDir, ...others].join(path.delimiter),
    HERDR_SOCKET_PATH: gateway,
    HERDR_BIN_PATH: path.join(shimDir, 'herdr.exe'),
    HERDWARDEN_GATEWAY: gateway,
    HERDWARDEN_SOCKET: real.socket,
    ...(real.bin && { HERDWARDEN_BIN: real.bin }),
  };
  const previous = Object.fromEntries(Object.keys(set).map((k) => [k, env[envKey(env, k)] ?? null]));
  return { set, previous, real };
}

const quoteSh = (s) => `'${s.replaceAll("'", "'\\''")}'`;

export const formats = {
  // 只含 ASCII，PowerShell 用什么编码读都不会乱
  json: ({ set, previous }) => JSON.stringify({ set, previous }).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n',
  // UTF-16 带标记，由批处理用 type 读，中文目录在各种代码页下都不乱
  cmd: ({ set }) => Buffer.from('\ufeff' + Object.entries(set).map(([k, v]) => `${k}=${v}\r\n`).join(''), 'utf16le'),
  // Git Bash 的 PATH 是另一种写法，在它里面拼。只记第一次进入前的值，重复进入后退出也能回到最初
  sh: ({ set, previous }) => {
    const { PATH, ...rest } = set, dir = quoteSh(PATH.split(path.delimiter)[0]);
    const restore = Object.keys(rest).map((k) => (previous[k] === null ? `unset ${k}` : `export ${k}=${quoteSh(previous[k])}`));
    return [
      'if ! type herdwarden_exit >/dev/null 2>&1; then',
      '_hm_path=$PATH',
      `herdwarden_exit() { PATH=$_hm_path; ${restore.join('; ')}; unset -f herdwarden_exit; }`,
      'fi',
      `_hm_dir=$(cygpath -u ${dir}); _hm_rest=":$PATH:"; _hm_rest=\${_hm_rest//":$_hm_dir:"/:}`,
      '_hm_rest=${_hm_rest#:}; export PATH="$_hm_dir:${_hm_rest%:}"',
      ...Object.entries(rest).map(([k, v]) => `export ${k}=${quoteSh(v)}`),
      '',
    ].join('\n');
  },
};
