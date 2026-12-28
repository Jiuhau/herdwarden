// 测试用的第五家：只写了身份、后台、额度、信任、会话归属；窗口写成空对象，会话编号放哪个环境变量也没写。
import fs from 'node:fs';
import path from 'node:path';
import { existing, fold, readJson, rewrite, slash } from './common.mjs';

const trustFile = (home) => path.join(home, 'trust.json');
export default {
  id: 'nova', label: 'Nova',
  setup: { name: 'Nova', how: '假的', home: '.nova', quota: 'nova-usage', extension: '.cmd',
    capabilities: { homeEnv: 'NOVA_HOME', efforts: ['low', 'medium', 'high'] }, models: [], modelSource: 'nova-file' },
  background: { base: 'acp', entry: 'cmd', accountEnv: 'NOVA_ACCOUNT', args: ['acp'], mode: null, realTested: false, approveTools: true,
    tiers: { now: 'restart', step: 'restart', restart: 'restart' }, takeover: (t) => ['--session', t.sessionId], notes: [] },
  models: { 'nova-file': ({ home }) => readJson(path.join(home, 'models.json')) },
  quota: () => import('../../quota/lib/sources/nova.mjs'),
  sessions: { files: (home, id) => existing([path.join(home, 'chats', id + '.jsonl')]) },
  trust: {
    state: (home, dir) => ({ trusted: (readJson(trustFile(home)) ?? []).some((at) => fold(at) === fold(dir)) }),
    write: (home, dir) => rewrite(trustFile(home), () => JSON.stringify([...readJson(trustFile(home)) ?? [], slash(dir)])),
  },
  window: {},
};
