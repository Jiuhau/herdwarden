// 测试共用：临时目录里的一套管家数据、中控台数据和假采集，碰不到正式的任何东西。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../..', import.meta.url));

export const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

export async function sandbox(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr 中控台-'));
  // 接口回了「停了」到进程真退出还有一小会儿，它占着的目录删不掉就等一等再删
  t.after(async () => {
    for (let left = 50; ; left--) {
      try { return fs.rmSync(root, { recursive: true, force: true }); } catch (error) {
        if (!left) throw error;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  });
  const home = path.join(root, 'home'), consoleData = path.join(root, 'console'), port = await freePort();
  fs.mkdirSync(home);
  fs.mkdirSync(consoleData);
  const quotaCli = path.join(root, 'quota.mjs');
  fs.writeFileSync(quotaCli, "console.log('[]');\n");
  const override = path.join(root, 'override.json');
  fs.writeFileSync(override, JSON.stringify({ manager: REPO, quotaCli, liveWindows: false, windowMap: path.join(root, 'windows.js'),
    stateDir: path.join(home, 'console'), consoleData, ...extra }));
  const scheduler = path.join(root, 'scheduler.json');
  fs.writeFileSync(scheduler, JSON.stringify({ data: path.join(root, 'sched'), apiPort: await freePort() }));
  const env = { ...process.env, HERDWARDEN_HOME: home, HERDWARDEN_CONSOLE_SETTINGS: override, AGENT_SCHED_SETTINGS: scheduler };
  for (const name of ['AGENTS_REGISTRY_FILE', 'AGENT_CONSOLE_DATA_DIR', 'HERDWARDEN_CONSOLE_TOKEN_FILE', 'HERDWARDEN_CONSOLE_PORT']) delete env[name];
  return { root, home, consoleData, port, env };
}
