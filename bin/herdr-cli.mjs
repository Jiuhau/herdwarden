#!/usr/bin/env node
// AI 用的薄命令正文，由 herdr.exe 调用。判断规则见 src/cli-policy.mjs。
import { spawn } from 'node:child_process';
import { gatewaySocket, realHerdr } from '../src/channel.mjs';
import { judgeCli } from '../src/cli-policy.mjs';
import { checkGateway } from '../src/gateway.mjs';

const argv = process.argv.slice(2);

// 和 Herdr 自己的报错同样格式：标准错误里一行 JSON，退出码 1
function refuse(code, message) {
  process.stderr.write(JSON.stringify({ id: 'cli:manager', error: { code, message } }) + '\n');
  process.exit(1);
}
const PROBLEMS = {
  EPERM: 'Herdr 网关在运行，但当前权限连不上它',
  EACCES: 'Herdr 网关在运行，但当前权限连不上它',
  no_answer: 'Herdr 网关没有回应',
  not_gateway: '网关地址上跑着的不是网关，多半是有人直接运行 herdr 另起了一个服务',
};

const verdict = judgeCli(argv);
if (verdict.action !== 'run') refuse('manager_denied', `${verdict.reason}。${verdict.entry}（没有执行）`);

const gateway = gatewaySocket();
if (verdict.gateway) {
  const problem = gateway ? await checkGateway(gateway) : '没有网关地址';
  if (problem) {
    refuse('manager_gateway_unavailable', `${PROBLEMS[problem] ?? `Herdr 网关没在运行（${problem}），重新打开一个 AI 窗口会把它拉起来`}。`
      + '这条命令没有执行，也没有改走直连。请告诉用户。');
  }
}

const { bin } = realHerdr();
if (!bin) refuse('manager_herdr_not_found', '找不到原版 herdr 程序，这条命令没有执行。');
const child = spawn(bin, argv, { stdio: 'inherit', env: { ...process.env, ...(gateway && { HERDR_SOCKET_PATH: gateway }) } });
process.on('SIGINT', () => {}); // 控制台会直接通知子进程，这里等它自己结束
child.on('error', (e) => refuse('manager_herdr_failed', `原版 herdr 启动失败：${e.code ?? e.message}`));
child.on('exit', (code) => process.exit(code ?? 1));
