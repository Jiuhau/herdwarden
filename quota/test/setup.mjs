// 测试用的管家数据目录和账号名单。要排在被测模块前面导入。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hideReal } from '../../scheduler/test/hide-real.mjs';

export const home = mkdtempSync(join(tmpdir(), 'hm-quota-home-'));
export const registryFile = fileURLToPath(new URL('./registry.fixture.json', import.meta.url));
export const config = {
  lines: {
    proxy: { wrapperOnly: ['agy'] },
    vpn: {
      down: '线路断开', unknown: '线路状态未知',
      status: { command: join(home, 'missing-status'), up: ['connected'], down: ['disconnected', 'connecting'] },
      clients: { claude: { entry: join(home, 'entry.ps1'), tunnel: { port: 1 }, down: '专线未就绪', unknown: '专线状态未知' } }
    }
  },
  routing: [
    { client: 'claude', reason: 'Claude 优先' },
    { client: 'agy', categories: ['reverse', 'ui'], reason: '前端与逆向' },
    { client: 'kimi', categories: ['reverse'], reason: '逆向候补' },
    { client: 'codex', reason: '日常' }
  ],
  avoidModels: { codex: '^gpt-6\\.2(?:-|$)' }
};
writeFileSync(join(home, 'config.json'), JSON.stringify(config));
// 名单里有两个 Claude 号，当作用户已经同意自动挑号
mkdirSync(join(home, 'scheduler'));
writeFileSync(join(home, 'scheduler', 'switches.json'), JSON.stringify({ multiAccount: { claude: '2026-12-22T00:00:00.000Z' } }));
process.env.HERDWARDEN_HOME = home;
process.env.AGENTS_REGISTRY_FILE = registryFile;
delete process.env.AI_POOL_DIR;
hideReal();
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
