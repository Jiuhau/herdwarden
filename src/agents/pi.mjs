// Pi。
import fs from 'node:fs';
import path from 'node:path';
import { fold, readJson, rewrite } from './common.mjs';
import window, { context, sessionFiles } from './pi-window.mjs';

// 底座记的会话标识可能是会话文件的整条路径，也可能只是编号；会话记录按编号找，两种都要认得
const sessionId = (id) => String(id ?? '').split(/[\\/]/).pop().replace(/\.jsonl$/i, '').replace(/^.*_/, '');

const quotaMeta = {
  kind: 'login-only',
  type: 'pi-auth-check',
  source: 'pi-auth-check',
  longPeriod: 'month',
  noQuotaText: '官方不提供剩余额度',
  // 只用于 stat 看变更时间，绝不读取内容。
  loginFile: 'auth.json',
  subscriptions: [
    {
      id: 'google-ai-ultra',
      name: 'Google AI Ultra',
      billing: '登录 7 天一到期',
      period: 'month',
      quotaText: '本月额度，官方不提供剩余数',
      exhaustedText: '本月已用完',
      exhaustedUnknownResetText: '本月已用完，重置时间没给',
      authArgs: ['auth', 'check', '--provider', 'google-ai-ultra', '--json'],
    },
  ],
};

function readTrust(file) {
  const entries = readJson(file);
  if (entries === null && !fs.existsSync(file)) return {};
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw Error('Pi trust.json 要写成对象');
  return entries;
}

function trustState(entries, dir) {
  const values = Object.entries(entries).filter(([key]) => fold(key) === fold(dir)).map(([, value]) => value);
  const denied = values.includes(false);
  return { denied, trusted: !denied && values.includes(true) };
}

export default {
  id: 'pi', label: 'Pi',

  setup: { name: 'Pi', how: '按官方说明装并登录', home: 'pi', quota: 'pi-auth-check', extension: '.cmd',
    capabilities: { homeEnv: 'PI_CODING_AGENT_DIR', herdrSource: 'herdr:pi', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], effortFlag: true, defaultModel: 'google-ai-ultra/gemini-helium' },
    models: [{ id: 'google-ai-ultra/gemini-helium', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
      { id: 'google-ai-ultra/gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'google-ai-ultra/gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'google-ai-ultra/gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
      { id: 'google-ai-ultra/gemini-3.5-flash-lite', efforts: ['minimal', 'low', 'medium', 'high'] }],
    modelSource: 'static' },

  trust: {
    proofs: ({ cwd, repo }) => [cwd, repo],
    writeOwn: true,
    state(home, dir) {
      return trustState(readTrust(path.join(home, 'trust.json')), dir);
    },
    write(home, dir) {
      const file = path.join(home, 'trust.json');
      rewrite(file, () => {
        const entries = readTrust(file);
        const { denied, trusted } = trustState(entries, dir);
        if (denied) throw Error('Pi 已明确标为不信任');
        if (!trusted) entries[dir] = true;
        return JSON.stringify(entries, null, 2) + '\n';
      });
    },
  },

  background: {
    // 这家没有 ACP，底座自带它的接法，走它自己的 rpc。底座会自己补 --mode rpc、--model、--thinking、--session，
    // 这里不重复写；它只认 sessionDir 等几个选项，别往 options 里塞 ACP 那套，会被它的严格校验挡下。
    base: 'pi', entry: 'cmd', args: [], mode: null, realTested: true,
    // 终端命令由客户端自己在任务外壳里起，不用关底座代跑；也没有权限询问，不用代批
    tiers: { now: 'now', step: 'step', restart: 'restart' },
    takeover: (t) => ['--session', sessionId(t.sessionId)],
    notes: ['第一次进这个目录要确认信任'],
    // 进程被收掉之后，底座把这个会话记成已退出，再发话一律被拒；续跑前先让它按原会话重开一次
    reopenBeforeResume: true,
  },

  sessions: { files: (home, id) => sessionFiles(home, sessionId(id)) },
  sessionEnv: ['PI_SESSION_ID'],
  integration: { id: 'pi' },
  context, window,

  quotaMeta,
  quota: async () => (await import('../../quota/lib/sources/login-only.mjs')).loginOnlySource(quotaMeta),
};
