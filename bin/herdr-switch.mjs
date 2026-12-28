#!/usr/bin/env node
// 哪些客户端经 Herdr 网关启动。改完下一次启动生效，已经开着的不受影响。
//   herdr-switch                  查看
//   herdr-switch kimi on|off      开、关
// --pointer 只给测试用。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { tag } from '../src/brand.mjs';
import { CLIENTS, POINTER, readPointer, writePointer } from '../src/pointer.mjs';

try {
  const { values, positionals: [client, state, ...rest] } = parseArgs({ allowPositionals: true, options: { pointer: { type: 'string', default: POINTER } } });
  const data = readPointer(values.pointer);
  const installed = typeof data?.install === 'string' && fs.existsSync(path.join(data.install, 'launcher', 'herdr-env.ps1'));
  const show = (name, on) => console.log(`${name}：${on ? '开' : '关'}`);
  if (client === undefined) {
    if (!installed) console.log('管家没装，或记录文件读不出来，全部当没开');
    for (const name of CLIENTS) show(name, installed && data.clients?.[name] === true);
  } else {
    if (!CLIENTS.includes(client) || !['on', 'off'].includes(state) || rest.length) throw new Error(`用法：herdr-switch [${CLIENTS.join('|')} on|off]`);
    const on = state === 'on';
    if (!installed) {
      if (on) throw new Error('管家没装，或记录文件读不出来，没有打开。先从安装包里运行 node scripts/install.mjs');
    } else writePointer(values.pointer, { ...data, clients: { ...data.clients, [client]: on } });
    show(client, on);
  }
} catch (e) { console.error(tag() + ' ' + e.message); process.exitCode = 1; }
