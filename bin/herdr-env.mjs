#!/usr/bin/env node
// 启动入口用的小工具：保证薄命令和网关可用，输出 AI 进程该带的环境。
//   herdr-env --format json|cmd|sh [--out 文件] [--no-start]
//   herdr-env --real      输出真正的 Herdr 程序和地址，给不是 Node 写的管家脚本用
// 网关或薄命令没准备好时仍输出环境，只在标准错误里提醒：Herdr 命令会报错，但不会悄悄改走直连，也不拦 AI 启动。
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { tag } from '../src/brand.mjs';
import { ensureShim } from '../src/build-shim.mjs';
import { realHerdr } from '../src/channel.mjs';
import { formats, managedEnv } from '../src/env.mjs';
import { ensureGateway } from '../src/supervisor.mjs';

const warn = (what) => (e) => console.error(`${tag()} ${what}，AI 里的 Herdr 命令会报错，不会改走直连：${e.message}`);
try {
  const { values } = parseArgs({ options: {
    format: { type: 'string', default: 'json' }, out: { type: 'string' }, 'no-start': { type: 'boolean' }, real: { type: 'boolean' },
  } });
  if (values.real) {
    const { bin, socket } = realHerdr();
    console.log(JSON.stringify({ bin, socket }));
  } else {
    if (!Object.hasOwn(formats, values.format)) throw new Error('--format 只能是 json、cmd 或 sh');
    try { ensureShim(); } catch (e) { warn('薄命令没准备好')(e); }
    const plan = managedEnv();
    if (!values['no-start']) await ensureGateway(plan.real).catch(warn('网关没接上'));
    const text = formats[values.format](plan);
    if (values.out) fs.writeFileSync(values.out, text); else process.stdout.write(text);
  }
} catch (e) { console.error(tag() + ' ' + e.message); process.exitCode = 1; }
