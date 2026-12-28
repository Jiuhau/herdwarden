// 订阅保持测试：默认空闲 60 秒，长测传 600，中途和结束各推一次事件。只用假上游。
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway, pipeName } from '../src/gateway.mjs';
import { fakeHerdr } from '../test/helpers/fake-herdr.mjs';

const half = Number(process.argv[2] ?? 60) * 500;
const at = (n) => path.join(os.tmpdir(), `herdwarden-soak-${process.pid}`, n);
const herdr = await fakeHerdr(at('herdr.sock'));
const gateway = createGateway({ listen: at('gw.sock'), upstream: at('herdr.sock') });
await gateway.start();
const started = Date.now(); let closed = false, text = '';
const s = net.connect(pipeName(at('gw.sock')), () => s.write('{"id":"s","method":"events.subscribe","params":{"subscriptions":[{"type":"tab.created"}]}}\n'));
s.on('data', (d) => { text += d; }).on('error', () => {}).on('close', () => { closed = true; });
for (const i of [1, 2]) { await delay(half); herdr.emit({ event: 'tab.created', data: { i } }); }
await delay(300);
const events = text.trim().split('\n').length - 1;
console.log(`${closed || events !== 2 ? '失败' : '通过'}：保持 ${Math.round((Date.now() - started) / 1000)} 秒，收到 ${events}/2 个事件，连接${closed ? '已断' : '还在'}`);
process.exitCode = closed || events !== 2 ? 1 : 0;
s.destroy(); await gateway.stop(); await herdr.stop();
