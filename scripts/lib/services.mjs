// 这份安装现在在跑的网关、页面接口、调度：先看它们自己的记录，再核对记录里的进程确实从这份安装起的。
import path from 'node:path';
import { FIXED_DIR } from '../../src/pointer.mjs';
import { confirmed, recorded } from '../../src/running.mjs';
import { TOKEN } from '../../console-plugin/manifest.mjs';
import { schedulerData } from '../install.mjs';

/** 问不到的网关怎么说、怎么办。row 是 services 给的，since 是这一版换上去的时间。返回 { old, text, fix }。 */
export function blockedGateway(row, own, since, install) {
  const p = own.find((x) => x.pid === row.pid), old = p ? p.at < since : null;
  const run = (word) => `node "${path.join(install, 'bin', 'herdr-gatewayd.mjs')}" ${word} --upstream "${row.upstream}"`;
  return { old, run, where: row.denied ? '在管理员身份的终端里跑' : '等一会儿再跑',
    text: `网关在跑${row.pid ? `（进程 ${row.pid}）` : ''}，但问不到它：${row.denied ? '权限不够，它是用管理员身份开的' : row.blocked}${old ? '。它是换上这一版之前启动的，还是旧版' : old === null ? '。是不是旧版看不出来' : ''}` };
}

/** 返回 [{ kind: page | scheduler | gateway, pid, port, tokenFile, upstream, build }]。own 是刚查的进程。 */
export async function services(home, own) {
  return confirmed(await recorded({ home, data: schedulerData(home), pageTokens: [path.dirname(path.join(FIXED_DIR, ...TOKEN))] }), own);
}
