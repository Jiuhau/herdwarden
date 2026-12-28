// Kimi Code。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existing, fold, fromTail, parseLine, readJson, rewrite, slash, subdirs } from './common.mjs';
import effort from '../../scheduler/lib/kimi-effort.cjs';
import window from './kimi-window.mjs';

const names = (dir) => { try { return fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
const mtime = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

// 主会话记录里有开出、完成、取消事件
function subagents({ home, sessionId, since }) {
  const sessions = path.join(home, 'sessions');
  const dir = names(sessions).map((wd) => path.join(sessions, wd, sessionId)).find((d) => fs.existsSync(path.join(d, 'agents', 'main', 'wire.jsonl')));
  if (!dir) return null;
  const open = new Map();
  for (const line of fs.readFileSync(path.join(dir, 'agents', 'main', 'wire.jsonl'), 'utf8').split('\n')) {
    if (!line.startsWith('{"type":"subagent.') && !line.startsWith('{"type":"task.terminated"')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'task.terminated') { for (const [id, x] of open) if (x.task === e.info?.taskId) open.delete(id); continue; }
    if (/\.(completed|failed|cancelled|canceled|killed|stopped|terminated)$/.test(e.type)) open.delete(e.subagentId);
    else if (e.type === 'subagent.spawned' && e.time >= since) open.set(e.subagentId, { task: e.taskId, at: e.time });
  }
  return { parentAt: mtime(path.join(dir, 'agents', 'main', 'wire.jsonl')), running: [...open].map(([id, x]) => ({ id, at: Math.max(x.at, mtime(path.join(dir, 'agents', id, 'wire.jsonl'))) })) };
}

function trustRecord(home, dir) {
  const full = slash(dir);
  const slug = full.split('/').pop().toLowerCase().replaceAll(/[^a-z0-9._-]+/g, '-').replaceAll(/^-+|-+$/g, '')
    .slice(0, 40).replaceAll(/^-+|-+$/g, '');
  const hash = createHash('sha256').update(full.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(home, 'workspace-trust', `wd_${slug === '' || slug === '.' || slug === '..' ? 'workspace' : slug}_${hash}`);
}

export default {
  id: 'kimi', label: 'Kimi',
  sessionEnv: ['KIMI_CODE_SESSION_ID', 'KIMI_SESSION_ID'],
  entrySwitch: true,

  setup: { name: 'Kimi Code', how: '按 Kimi Code 官方说明装并登录',
    home: '.kimi-code', quota: 'kimi-usages', extension: '.cmd',
    capabilities: { homeEnv: 'KIMI_CODE_HOME', herdrSource: 'herdr:kimi', efforts: [], effortFlag: false, defaultModel: null },
    models: [], modelSource: 'kimi-config' },
  // 没有官方登记命令，直接写文件
  mcp: { homeEnv: 'KIMI_CODE_HOME', file: (home) => path.join(home, 'mcp.json') },
  integration: { id: 'kimi' },

  background: {
    base: 'acp', entry: 'cmd', accountEnv: 'KIMI_ACCOUNT', args: ['acp'], mode: null, realTested: false, approveTools: true,
    tiers: { now: 'restart', step: 'restart', restart: 'restart' },
    takeover: (t) => ['--session', t.sessionId],
    notes: ['第一次进这个目录要确认信任'],
    subagents,
    // 自动续接、中断续跑默认关
    autoOff: true,
    // 账号用自己的命令名启动时，进程名可能就是那个命令名
    runsAsCommand: true,
  },

  models: { 'kimi-config': ({ home, python }) => effort.kimiModels(home, python) },
  quota: () => import('../../quota/lib/sources/kimi.mjs'),

  sessions: { files: (home, id) => existing(subdirs(path.join(home, 'sessions')).map((dir) => path.join(dir, id, 'agents', 'main', 'wire.jsonl'))) },

  trust: {
    // 按仓库根查
    byRepo: true,
    state(home, dir) {
      const record = readJson(trustRecord(home, dir));
      return { trusted: typeof record?.root === 'string' && fold(record.root) === fold(dir) };
    },
    write(home, dir) {
      if (!fs.existsSync(home)) throw Error('账号还没初始化');
      const file = trustRecord(home, dir);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      rewrite(file, () => JSON.stringify({ root: slash(dir), trustedAt: Date.now() }));
    },
  },

  context: {
    hookConfig: ['config.toml'],
    usage: (file) => fromTail(file, (l) => {
      if (l.includes('"type":"context.apply_compaction"')) return null;
      if (!l.includes('"usage.record"')) return undefined;
      const r = parseLine(l);
      if (r?.type !== 'usage.record' || r.agentId !== 'main') return undefined;
      const { inputOther = 0, inputCacheRead = 0, inputCacheCreation = 0, output = 0 } = r.usage ?? {};
      return { used: inputOther + inputCacheRead + inputCacheCreation + output };
    }),
    hookDirs: ({ home }) => [path.join(home, 'hooks', 'context-watch-state')],
    claim: ({ level, used, at }) => ({ lastLevel: level, used, at }),
  },

  window,
};
