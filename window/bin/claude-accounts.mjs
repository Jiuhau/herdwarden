// Claude 的会话记录目录。公共脚本目录里有同名脚本就用它。目录信任见 lib/folder-trust.mjs。
import os from 'node:os';
import path from 'node:path';
import { shared } from '../lib/bridge.mjs';
import { accountHome, accountsOf, client } from './agents-registry.mjs';

// 找会话文件的顺序：本账号的目录，当前进程的配置目录，其余已知账号。
function roots(account = null, { env = process.env, home = os.homedir() } = {}) {
  const all = accountsOf('claude'), own = all.find((a) => a.id === account);
  const legacy = client('claude')?.capabilities.legacyHomes ?? [];
  return [...new Set([own && accountHome(own, { home }), env.CLAUDE_CONFIG_DIR, ...all.map((a) => accountHome(a, { home })),
    ...legacy.map((dir) => accountHome({ home: dir }, { home }))].filter(Boolean).map((dir) => path.normalize(dir)))];
}

const other = await shared('bin/claude-accounts.mjs');
export const claudeSessionRoots = other?.claudeSessionRoots ?? roots;
