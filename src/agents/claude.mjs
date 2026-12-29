// Claude Code。
import fs from 'node:fs';
import path from 'node:path';
import { EFFORTS, existing, fold, fromTail, millis, percent, quotaRow, readJson, rewrite, slash, subdirs, tailRecords } from './common.mjs';
import window from './claude-window.mjs';

// 快照只给数量。主动后台和超时转后台都有后台编号，按通知销账。
function commands(file, sessionId) {
  const calls = new Map(), running = new Map();
  let text = null, replyId = null, queued = false;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.isSidechain) continue;
    const content = row.message?.content;
    // 自动送来的通知可能没有 sessionId，文件本身已按会话编号定位。
    if (row.type === 'user' && typeof content === 'string' && content.startsWith('<task-notification>')) {
      running.delete(content.match(/<task-id>([^<]+)<\/task-id>/)?.[1]);
      text = null;
    }
    if (row.sessionId !== sessionId) continue;
    if (row.type === 'queue-operation') {
      queued = row.operation === 'enqueue';
      if (row.operation === 'dequeue') text = null;
    }
    if (row.type === 'attachment' && row.attachment?.type === 'queued_command') text = null;
    if (row.type === 'user') {
      text = null;
      const id = row.toolUseResult?.backgroundTaskId;
      if (id && Array.isArray(content)) {
        const call = calls.get(content.find(b => b.type === 'tool_result')?.tool_use_id);
        if (call) running.set(id, { id, ...call });
      }
    }
    if (row.type !== 'assistant') continue;
    text = null;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === 'tool_use' && block.name === 'Bash' && block.input?.command)
        calls.set(block.id, { command: block.input.command, started: Date.parse(row.timestamp) });
      if (block.type === 'text' && row.message.stop_reason === 'end_turn' && !row.isApiErrorMessage) {
        text = block.text;
        replyId = row.uuid;
      }
    }
  }
  return { text: queued ? null : text, replyId, running: [...running.values()] };
}

const quote = (text) => `'${text.replaceAll("'", "''")}'`;
const SHORT = { 'claude-opus-5-5': 'opus', 'claude-sonnet-5-5': 'sonnet' }; // 和派活名单里的写法一致，才能算到一起

export default {
  id: 'claude', label: 'Claude',
  sessionEnv: ['CLAUDE_CODE_SESSION_ID'],
  // 它会把自己的会话编号传给 MCP（2026-12-16 实测，别家不传）
  sessionEnvInMcp: true,
  entrySwitch: true,

  setup: { name: 'Claude Code', how: 'npm install -g @anthropic-ai/claude-code，装完登录一次',
    home: '.claude', quota: 'claude-oauth-usage', extension: '.ps1',
    // 账号目录就是默认目录时去掉这个变量：设了它 Claude 会换一处读自己的设置
    launcher: (program, home) => `\uFEFFif ($env:CLAUDE_CONFIG_DIR -eq ${quote(path.join(home, '.claude'))}) { Remove-Item Env:CLAUDE_CONFIG_DIR }\r\n& ${quote(program)} @args\r\nexit $LASTEXITCODE\r\n`,
    // 默认账号不写目录变量，理由同上
    defaultEnv: false,
    capabilities: { homeEnv: 'CLAUDE_CONFIG_DIR', defaultHome: '~/.claude', herdrSource: 'herdr:claude', efforts: EFFORTS, effortFlag: true, defaultModel: 'sonnet' },
    models: [{ id: 'haiku', efforts: [] }, { id: 'sonnet', efforts: EFFORTS }, { id: 'opus', efforts: EFFORTS }], modelSource: 'static' },
  mcp: { homeEnv: 'CLAUDE_CONFIG_DIR',
    file: (home, { standard, userHome }) => path.join(standard ? userHome : home, '.claude.json'),
    add: (name, script) => ['mcp', 'add', name, '--scope', 'user', '--', 'node', script],
    remove: (name) => ['mcp', 'remove', name, '--scope', 'user'] },
  integration: { id: 'claude' },

  background: {
    wakeArgs: ['-p', '--no-session-persistence', '--max-turns', '1', '--tools', '', 'Reply-only-OK-without-tools'],
    base: 'claude', entry: 'ps1', accountEnv: 'CLAUDE_ACCOUNT', args: [], mode: 'bypassPermissions', realTested: true,
    tiers: { now: 'now', step: 'step', restart: 'restart' },
    takeover: (t) => ['--resume', t.sessionId],
    notes: ['用账号自己的入口打开，入口会先把目录登记成已信任'],
    subagents: 'engine', commands,
    // 总登记里现在是「自动」（固定自动，或时间规则排到今天自动）就在推荐名单里排最前
    firstWhenAuto: true,
  },

  quota: () => import('../../quota/lib/sources/claude.mjs'),

  sessions: { files: (home, id) => existing(subdirs(path.join(home, 'projects')).map((dir) => path.join(dir, id + '.jsonl'))) },

  trust: {
    file(home, { userHome, env }) {
      const standard = !env.CLAUDE_CONFIG_DIR && fold(home) === fold(path.join(userHome, '.claude'));
      return path.join(standard ? userHome : home, '.claude.json');
    },
    // Claude Code 按精确 cwd 查外部 CLAUDE.md 引用批准，工作树和子目录不能只靠仓库根跳过
    proofs: ({ cwd, repo }) => [cwd, repo],
    writeOwn: true,
    state(home, dir, { file = path.join(home, '.claude.json'), inherit = false } = {}) {
      const projects = readJson(file)?.projects ?? {};
      const key = slash(dir);
      const own = projects[key];
      const ready = own?.hasTrustDialogAccepted === true
        && (own.hasClaudeMdExternalIncludesApproved === true || own.hasClaudeMdExternalIncludesWarningShown === true);
      if (ready) return { trusted: true, exact: true };
      const accepted = Object.keys(projects).filter(k => projects[k]?.hasTrustDialogAccepted === true);
      const trusted = new Set(accepted.map(fold));
      for (let at = dir; ; at = path.dirname(at)) {
        if (trusted.has(fold(at))) return { trusted: true, exact: false };
        if (!inherit || path.dirname(at) === at) return { trusted: false };
      }
    },
    write(home, dir, { file = path.join(home, '.claude.json'), repo } = {}) {
      const key = slash(dir);
      if (!fs.existsSync(file)) throw Error('账号还没初始化');
      rewrite(file, () => {
        const config = readJson(file);
        config.projects ??= {};
        const prev = config.projects[key];
        // 用户曾明确拒绝外部引用（弹过警告且未批准）时，保留原选择，绝不强改回 true
        const declined = prev?.hasClaudeMdExternalIncludesWarningShown === true
          && prev?.hasClaudeMdExternalIncludesApproved === false;
        config.projects[key] = {
          allowedTools: [],
          ...prev,
          hasTrustDialogAccepted: true,
          ...(declined ? {} : {
            hasClaudeMdExternalIncludesApproved: true,
            hasClaudeMdExternalIncludesWarningShown: true,
          }),
        };
        if (repo && fold(repo) !== fold(dir)) {
          const repoKey = slash(repo);
          if (config.projects[repoKey]?.hasTrustDialogAccepted !== true) {
            config.projects[repoKey] = {
              allowedTools: [],
              ...config.projects[repoKey],
              hasTrustDialogAccepted: true,
            };
          }
        }
        return JSON.stringify(config, null, 2);
      });
    },
  },

  context: {
    hookConfig: ['settings.json'],
    usage: (file) => fromTail(file, (l) => {
      if (l.includes('"subtype":"compact_boundary"')) return null; // 压缩后还没有新的数
      const at = l.lastIndexOf('"usage":{');
      if (at < 0 || !l.includes('"type":"assistant"') || l.includes('"isSidechain":true')) return undefined;
      const u = l.slice(at, at + 800), num = (k) => Number(u.match(new RegExp(`"${k}":(\\d+)`))?.[1] ?? 0);
      return { used: num('input_tokens') + num('cache_creation_input_tokens') + num('cache_read_input_tokens') };
    }),
    // 几个账号共用一套钩子，记录统一写在老目录
    hookDirs: ({ home, capabilities }) => [home, ...(capabilities.legacyHomes ?? [])].map((d) => path.join(d, 'context-watch')),
    claim: ({ bucket, used, at }) => ({ bucket, ctx: used, at: new Date(at).toISOString() }),
  },

  statusline: {
    windows: (input) => [['five_hour', 'five_hour'], ['seven_day', 'week']].flatMap(([field, key]) => {
      const limit = input.rate_limits?.[field];
      const left = Number.isFinite(limit?.used_percentage) ? percent(100 - limit.used_percentage) : null;
      return left === null ? [] : [quotaRow(key, left, millis(limit.resets_at))];
    }),
    account: ({ env, homeIs }) => (env.CLAUDE_CONFIG_DIR ? homeIs(env.CLAUDE_CONFIG_DIR) : null),
    observed({ input, now }) {
      if (typeof input.transcript_path !== 'string') return null;
      const found = tailRecords(input.transcript_path, '"assistant"').find((r) => r.type === 'assistant' && r.message?.model !== '<synthetic>');
      const replied = found ? Date.parse(found.timestamp) || null : null;
      return replied === null ? null : Math.min(now, replied);
    },
    complete: (has) => has(null, 'five_hour') && has(null, 'week'),
  },

  blocks: { dir: 'projects', file: /^[0-9a-f-]{36}\.jsonl$/, session: (f) => path.basename(f, '.jsonl'), hint: '"refusal"',
    read: (r) => r.type === 'assistant' && r.message?.stop_reason === 'refusal' ? { at: Date.parse(r.timestamp), model: r.message.model } : null,
    model: (model) => SHORT[model] ?? model },

  statusPage: { url: 'https://status.claude.com/api/v2/status.json', pageUrl: 'https://status.claude.com/', format: 'statuspage', label: 'Anthropic' },

  window,
};
