// 量薄命令比直接用原版多花多少时间。只用假上游，各跑 15 次取中位数和最大值，一次只跑一个进程。
//   node scripts/latency.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { gatewayFor, realHerdr } from '../src/channel.mjs';
import { ensureShim } from '../src/build-shim.mjs';
import { managedEnv } from '../src/env.mjs';
import { createGateway } from '../src/gateway.mjs';
import { fakeHerdr } from '../test/helpers/fake-herdr.mjs';

if (!isMainThread) {
  // 上游和网关放在另一个线程，主线程同步等子进程时它们照常工作
  await fakeHerdr(workerData.socket);
  await createGateway({ listen: workerData.gate, upstream: workerData.socket }).start();
  (await import('node:worker_threads')).parentPort.postMessage('ready');
} else {
  ensureShim();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-latency-')), socket = path.join(root, 'herdr.sock');
  const env = { ...process.env, APPDATA: root, HERDWARDEN_HOME: root, HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: realHerdr().bin };
  const ai = { ...env, ...managedEnv(env).set };
  const worker = new Worker(new URL(import.meta.url), { workerData: { socket, gate: gatewayFor(socket, env).socket } });
  await new Promise((resolve) => worker.once('message', resolve));
  const measure = (name, file, withEnv) => {
    const times = [];
    for (let i = 0; i < 15; i++) {
      const t = performance.now(), r = spawnSync(file, ['pane', 'current', '--current'], { env: withEnv, windowsHide: true });
      times.push(performance.now() - t);
      if (r.error) throw r.error;
    }
    times.sort((a, b) => a - b);
    console.log(`${name}：中位 ${times[7].toFixed(0)} 毫秒，最大 ${times[14].toFixed(0)} 毫秒`);
  };
  measure('原版直连', env.HERDR_BIN_PATH, env);
  measure('薄命令经网关', ai.HERDR_BIN_PATH, ai);
  await worker.terminate();
  fs.rmSync(root, { recursive: true, force: true });
}
