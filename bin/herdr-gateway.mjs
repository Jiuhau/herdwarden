#!/usr/bin/env node
// 前台启动网关。两个地址都必须写明，不猜，免得接错到正在用的 Herdr。
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createGateway } from '../src/gateway.mjs';
import { fileLog } from '../src/log.mjs';

const usage = '用法：herdr-gateway --listen <网关地址> --upstream <Herdr 地址> [--log 文件] [--policy 判断模块]';
try {
  const { values } = parseArgs({ options: {
    listen: { type: 'string' }, upstream: { type: 'string' }, log: { type: 'string' }, policy: { type: 'string' },
  } });
  if (!values.listen || !values.upstream) throw new Error(usage);
  const decide = values.policy ? (await import(pathToFileURL(path.resolve(values.policy)))).decide : undefined;
  if (values.policy && typeof decide !== 'function') throw new Error('判断模块没有导出 decide');
  const gateway = createGateway({
    listen: values.listen, upstream: values.upstream, decide,
    log: values.log ? fileLog(values.log) : (e) => console.error(JSON.stringify(e)),
  });
  await gateway.start();
  console.log(`网关已启动\n  监听 ${gateway.listenPipe}\n  转给 ${gateway.upstreamPipe}`);
  // 由看护进程开的：报告就绪，看护没了就跟着退，不留孤儿
  process.send?.('ready');
  // 要换新版：手上没有请求才让位。先停止接新的再回话，之后看护断开通道，自己就退
  process.on('message', (m) => {
    if (m !== 'retire') return;
    const active = gateway.active();
    if (!active) gateway.stop();
    process.send({ retire: active });
  });
  process.once('disconnect', () => gateway.stop().then(() => process.exit(0)));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => gateway.stop().then(() => process.exit(0)));
} catch (e) {
  console.error(e.code === 'EADDRINUSE' ? '这个网关地址已经有程序在监听，没有启动。' : e.message);
  process.exit(e.code === 'EADDRINUSE' ? 3 : 1); // 看护进程靠 3 认出地址被占
}
