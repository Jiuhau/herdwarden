// 测试用：复制一份总登记，把不在用户目录下的账号目录挪进 dir。用户目录下的会跟着测试的 USERPROFILE 走。
import fs from 'node:fs';
import path from 'node:path';
import { REGISTRY_FILE } from './agents-registry.mjs';

export function sandboxRegistry(dir) {
  const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
  const homes = {};
  for (const item of data.accounts) {
    if (/^[a-z]:[\\/]users[\\/]/i.test(item.home)) { homes[item.id] = path.join(dir, item.home.replace(/^[a-z]:[\\/]users[\\/][^\\/]+[\\/]/i, '')); continue; }
    const home = path.join(dir, 'appdata', path.basename(item.home)).replace(/\\/g, '/');
    item.args = item.args.map((arg) => arg.replaceAll(item.home.replace(/\//g, '\\'), home).replaceAll(item.home, home));
    for (const [key, value] of Object.entries(item.env)) if (value === item.home) item.env[key] = home;
    item.home = homes[item.id] = home;
  }
  const file = path.join(dir, 'agents-registry.json');
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return { file, data, homes };
}
export function putTranscript(homes, client, account, id, text = '{}\n') {
  const parts = { claude: ['projects', 'fixture', id + '.jsonl'], codex: ['sessions', '2026', '12', '05', `rollout-2026-12-05T12-00-00-${id}.jsonl`],
    agy: ['antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'], kimi: ['sessions', 'fixture', id, 'agents', 'main', 'wire.jsonl'] }[client];
  const file = path.join(homes[account], ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, text);
  return file;
}
