#!/usr/bin/env node
// 网关看护的命令行。平时不用手动运行，启动入口会自动拉起。
import { parseArgs } from 'node:util';
import { realHerdr } from '../src/channel.mjs';
import { ensureGateway, gatewayStatus, renewGateway, stopGateway, supervise } from '../src/supervisor.mjs';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { upstream: { type: 'string' }, home: { type: 'string' }, 'write-guard': { type: 'boolean' } } });
  if (values.home) process.env.HERDWARDEN_HOME = values.home;
  const real = realHerdr(), upstream = values.upstream ?? real.socket;
  const show = (s) => console.log(s ? JSON.stringify(s, null, 2) : '网关没在运行');
  switch (positionals[0]) {
    case 'supervise': if (!await supervise(upstream, { onStop: () => process.exit(0) })) process.exit(0); break;
    case 'start': show(await ensureGateway({ ...real, socket: upstream })); break;
    case 'status': show(await gatewayStatus(upstream)); break;
    case 'renew': {
      const done = await renewGateway(upstream);
      console.log({ none: '网关没在运行', current: '已经是这一版', renewed: '换成这一版了', busy: `没换：${done.active == null ? '数不出手上有没有请求' : `手上有 ${done.active} 个请求`}，过一会儿再跑` }[done.state]);
      if (done.state === 'busy') process.exitCode = 1;
      break;
    }
    case 'stop': show(await stopGateway(upstream)); break;
    default: throw new Error('用法：herdr-gatewayd <start|status|renew|stop> [--upstream Herdr地址] [--home 数据目录]');
  }
} catch (e) { console.error(e.message); process.exit(1); }
