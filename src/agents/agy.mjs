// Antigravity 命令行（agy）。
import fs from 'node:fs';
import path from 'node:path';
import { EFFORTS, existing, fold, millis, percent, proto, quotaRow, readJson, rewrite, SAFE_MODEL, tailRecords } from './common.mjs';
import window from './agy-window.mjs';

const dataDir = (home) => path.join(home, 'antigravity-cli');
const database = (home, id) => path.join(dataDir(home), 'conversations', id + '.db');
const AGY_GROUPS = { gemini: 'Gemini', '3p': 'Claude / GPT' };
// 短窗口型号早一点提醒；读不到窗口多大按短的算，宁可早
const SHORT_WINDOW = 600_000, UNKNOWN_WINDOW = 524_288;

function usage(file) {
  // 用到才引：状态栏每次重画都会读到这个文件，不能带出 SQLite 的警告
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite'), db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    let used = null, window = null;
    for (const { data } of db.prepare('select data from gen_metadata order by idx desc limit 6').iterate()) {
      const row = proto(data), usage = proto(row.get(1)[0]).get(4);
      if (used === null && usage) { const count = proto(usage[0]), num = (k) => count.get(k)?.[0] ?? 0; used = num(2) + num(5); }
      let limits = row.get(3)?.[0];
      for (const key of [13, 2]) limits = limits && proto(limits).get(key)?.[0];
      window ??= (limits && proto(limits).get(22)?.[0]) || null;
      if (used !== null && window) break;
    }
    return used ? { used, window } : null;
  } finally { db.close(); }
}

const names = (dir) => { try { return fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
const mtime = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
// 每个子代理一个登记文件（状态一直是 ALIVE，不能看它），交回时给父会话发一条署名消息。
// 中途也可能发消息：发完又接着写了一阵、而且停下还不到一条长命令的工夫，仍算在跑。
const AGY_TAIL = 90_000, AGY_QUIET = 900_000;
function subagents({ home, sessionId, since, now }) {
  const data = dataDir(home), own = path.join(data, 'brain', sessionId, '.system_generated');
  if (!fs.existsSync(path.join(data, 'brain'))) return null;
  const reports = new Map();
  for (const f of names(path.join(own, 'messages'))) {
    if (!f.endsWith('.json') || f === 'read.json') continue;
    let m; try { m = JSON.parse(fs.readFileSync(path.join(own, 'messages', f), 'utf8')); } catch { continue; }
    reports.set(m.sender, Math.max(reports.get(m.sender) ?? 0, Date.parse(m.timestamp) || 0));
  }
  const written = (id) => { const db = database(home, id); return Math.max(mtime(db), mtime(db + '-wal')); };
  const running = [];
  for (const f of names(path.join(own, 'subagents'))) {
    const file = path.join(own, 'subagents', f), spawned = mtime(file);
    if (!f.endsWith('.json') || spawned < since) continue;
    let id; try { id = JSON.parse(fs.readFileSync(file, 'utf8')).conversationId; } catch { continue; }
    const active = Math.max(spawned, written(id)), reported = reports.get(id);
    if (!reported || (active > reported + AGY_TAIL && now - active < AGY_QUIET)) running.push({ id, at: active });
  }
  return { running, parentAt: written(sessionId) };
}

function readModels({ client, run }) {
  const rowsOf = ({ code, out }) => {
    const rows = new Map(), leveled = new RegExp(`^(.*)-(${client.capabilities.efforts.join('|')})$`);
    for (const id of out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)[0]).filter((l) => SAFE_MODEL.test(l) && l.startsWith(client.capabilities.meteredModelPrefix))) {
      const m = leveled.exec(id), name = m ? m[1] : id;
      if (!rows.has(name)) rows.set(name, []);
      if (m) rows.get(name).push(m[2]);
    }
    if (code) throw new Error(`客户端报错退出（${code}），多半是没登录`);
    if (!rows.size) throw new Error('客户端没给出任何模型，多半是没登录');
    return [...rows].map(([model, efforts]) => ({ model, efforts }));
  };
  const answer = run(['models']);
  return answer instanceof Promise ? answer.then(rowsOf) : rowsOf(answer);
}

export default {
  id: 'agy', label: 'Antigravity',
  sessionEnv: ['ANTIGRAVITY_CONVERSATION_ID'],
  sessionEnvLast: true, // 命令行里几家的会话变量都在时先认别家
  entrySwitch: true,

  setup: { name: 'Antigravity 命令行（agy）', how: '按 Antigravity 官方说明装并登录',
    home: '.gemini', quota: 'agy-usage', extension: '.cmd',
    capabilities: { homeEnv: null, herdrSource: 'herdr:antigravity_cli', aliases: ['antigravity-cli'], efforts: EFFORTS, effortFlag: true, defaultModel: null, meteredModelPrefix: 'gemini-' },
    models: [], modelSource: 'agy-cli',
    // 没有换账号目录的环境变量，用参数指
    another: (home) => ({ args: ['--gemini_dir=' + home], env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' } }) },
  // 换账号目录靠启动参数，它的 mcp 子命令认不认没验证过：不是默认目录就直接写文件
  mcp: { homeEnv: null, commandOnlyDefault: true,
    file: (home) => path.join(home, 'config', 'mcp_config.json'),
    add: (name, script) => ['mcp', 'add', name, 'node', script],
    remove: (name) => ['mcp', 'remove', name] },
  integration: { id: 'antigravity-cli', onlyDefault: true },

  background: {
    base: 'acp', entry: 'cmd', args: ['acp'], mode: null, realTested: false, approveTools: true,
    // 带档位的型号在 agy 里是「型号-档位」一个整体
    model: (model, effort) => ({ model: effort ? `${model}-${effort}` : model }),
    tiers: { now: 'restart', step: 'restart', restart: 'restart' },
    takeover: (t) => ['--conversation', t.sessionId],
    notes: ['第一次进这个目录要确认信任'],
    subagents,
  },

  models: { 'agy-cli': readModels },
  quota: () => import('../../quota/lib/sources/agy.mjs'),

  sessions: {
    // 对话记录优先；刚建的会话可能只有库文件。
    files: (home, id) => existing([path.join(dataDir(home), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), database(home, id)]).slice(0, 1),
    dataDir,
  },

  trust: {
    // 有没有父子继承查不实，只认本目录；信任过仓库根也算数，写还是写本目录
    proofs: ({ cwd, repo }) => [cwd, repo], writeOwn: true,
    state(home, dir) {
      const list = readJson(path.join(dataDir(home), 'settings.json'))?.trustedWorkspaces;
      return { trusted: Array.isArray(list) && list.some((item) => fold(item) === fold(dir)) };
    },
    write(home, dir) {
      const file = path.join(dataDir(home), 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      rewrite(file, () => {
        const settings = readJson(file) ?? {};
        const list = Array.isArray(settings.trustedWorkspaces) ? settings.trustedWorkspaces : [];
        return JSON.stringify({ ...settings, trustedWorkspaces: [...list, dir] }, null, 2) + '\n';
      });
    },
  },

  context: {
    hookConfig: ['config', 'hooks.json'],
    usage, file: database,
    band: (window) => ((window || UNKNOWN_WINDOW) <= SHORT_WINDOW ? { first: 300_000, step: 80_000 } : null),
    // 状态栏脚本不分账号，记录统一写在默认号目录
    hookFile: ({ data, registry, sessionId }) => path.join(registry.agyCacheDir({ registry: data }), `ctx-watch-${sessionId}.json`),
    claim: ({ bucket, used, window, model, at }) => ({ bucket, ctx: used, win: window || UNKNOWN_WINDOW, model, ts: at }),
  },

  statusline: {
    // 桶名是 <组>-5h 和 <组>-weekly。认不出的桶不记。
    windows: (input) => Object.entries(input.quota ?? {}).flatMap(([name, bucket]) => {
      const match = /^(gemini|3p)-(5h|weekly)$/.exec(name);
      if (!match || !bucket) return [];
      const group = AGY_GROUPS[match[1]], key = match[2] === '5h' ? 'five_hour' : 'week';
      // 周额度用完时客户端会停用 5 小时这一项，要记下「停用」，才分得出它和「没给」
      if (bucket.disabled === true) return [{ ...quotaRow(key, null, null, group), disabled: true }];
      const left = typeof bucket.remaining_fraction === 'number' ? percent(bucket.remaining_fraction * 100) : null;
      // 只认绝对时间。reset_in_seconds 在旧数据重画时会让重置点不断后移，冒充新周期
      const resetsAt = millis(bucket.reset_time);
      if (left === null || (resetsAt === null && Number.isFinite(bucket.reset_in_seconds))) return [];
      return [quotaRow(key, left, resetsAt, group)];
    }),
    // 两个号共用一个脚本，环境里认不出来，看会话记录落在哪个号的目录下
    account({ input, accounts, only, folded }) {
      if (typeof input.transcript_path !== 'string') return null;
      const seen = folded(input.transcript_path);
      return only(accounts.filter((a) => seen.startsWith(folded(dataDir(a.home)) + path.sep)));
    },
    observed({ input, now }) {
      if (typeof input.transcript_path !== 'string') return null;
      const found = tailRecords(input.transcript_path, '"MODEL"').find((r) => r.source === 'MODEL');
      const replied = found ? Date.parse(found.created_at) || null : null;
      if (replied === null) return null;
      // 剩余秒数若是取数当时算的，这里能得到更早（更保守）的时间
      const fetched = Object.values(input.quota ?? {}).flatMap((b) => {
        const reset = millis(b?.reset_time);
        return reset !== null && Number.isFinite(b.reset_in_seconds) ? [reset - b.reset_in_seconds * 1000 + 1000] : [];
      });
      return Math.min(now, replied, ...fetched);
    },
    complete: (has) => Object.values(AGY_GROUPS).every((group) => has(group, 'week') && has(group, 'five_hour')),
    // 和官方查询同一套特殊情况：周额度用完时只报周 0；停用的 5 小时不列出
    groups: (windows) => Object.values(AGY_GROUPS).map((label) => {
      const mine = windows.filter((w) => w.group === label);
      const week = mine.find((w) => w.key === 'week');
      const five = mine.find((w) => w.key === 'five_hour');
      const exhausted = five.disabled && week.remainingPercent === 0;
      return { label, windows: (exhausted ? [week] : [five, week]).filter((w) => !w.disabled)
        .map(({ key, remainingPercent, resetsAt }) => ({ key, remainingPercent, resetsAt: exhausted ? null : resetsAt })) };
    }),
  },

  blocks: { dir: 'antigravity-cli/brain', file: /^transcript\.jsonl$/, session: (f) => f.split(/[\\/]/).at(-4), hint: 'content safety filters',
    read: (r) => /blocked by content safety filters/.test(r.error ?? '') ? { at: Date.parse(r.created_at), model: r.model } : null,
    model: (model) => model.replace(/^(gemini.*)-(?:low|medium|high)$/, '$1') },

  statusPage: { url: 'https://status.cloud.google.com/incidents.json', pageUrl: 'https://status.cloud.google.com/', format: 'gcp-incidents', label: 'Google Cloud', servicePattern: 'gemini|vertex|generative|cloud code' },

  window,
};
