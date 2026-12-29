import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalClient, sessionOwner } from '../../window/bin/agents-registry.mjs';
import { enrichItems, registryAccountsSummary, resolveWindowAccount } from '../window/window-live.mjs';

function touch(file, text = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

test('resolves window accounts by session home for multi-account clients and directly for single-account clients', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-live-'));
  try {
    const homes = {
      c1: path.join(root, 'claude-1'),
      c2: path.join(root, 'claude-2'),
      a1: path.join(root, 'agy-1'),
      a2: path.join(root, 'agy-2'),
      cx: path.join(root, 'codex'),
      km: path.join(root, 'kimi'),
    };
    const registry = {
      schema: 1,
      clients: [
        { id: 'claude', label: 'Claude', capabilities: { homeEnv: 'CLAUDE_CONFIG_DIR' } },
        { id: 'agy', label: 'Antigravity', capabilities: { aliases: ['antigravity-cli'] } },
        { id: 'codex', label: 'Codex', capabilities: { homeEnv: 'CODEX_HOME' } },
        { id: 'kimi', label: 'Kimi', capabilities: { homeEnv: 'KIMI_CODE_HOME' } },
      ],
      accounts: [
        { id: 'base-claude', client: 'claude', label: 'cc1', command: 'cc1', home: homes.c1 },
        { id: 'team-claude', client: 'claude', label: 'cc2', command: 'cc2', home: homes.c2 },
        { id: 'main-agy', client: 'agy', label: 'Antigravity', command: 'ag1', home: homes.a1 },
        { id: 'alt-agy', client: 'agy', label: 'Antigravity 2 号', command: 'ag2', home: homes.a2 },
        { id: 'main-codex', client: 'codex', label: 'Codex', command: 'cx1', home: homes.cx },
        { id: 'main-kimi', client: 'kimi', label: 'Kimi', command: 'km1', home: homes.km },
      ],
    };

    const at = '2026-12-19T04:00:00.000Z';
    touch(
      path.join(homes.c1, 'projects', 'demo', 'sess-c1.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: at, effort: 'high', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: '一号回复' }] } }) + '\n',
    );
    touch(
      path.join(homes.c2, 'projects', 'demo', 'sess-c2.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: at, message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: '二号回复' }] } }) + '\n',
    );
    touch(
      path.join(homes.a2, 'antigravity-cli', 'brain', 'sess-a2', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: at, model: 'gemini-4-neon-medium', content: 'ag2 回复' }) + '\n',
    );
    touch(
      path.join(homes.cx, 'sessions', '2026', '12', '19', 'rollout-2026-12-19T04-00-00-sess-cx.jsonl'),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'high' } }) + '\n',
    );
    touch(
      path.join(homes.km, 'sessions', 'ws', 'sess-km', 'agents', 'main', 'wire.jsonl'),
      JSON.stringify({ type: 'profile.bind', agentId: 'main', modelAlias: 'kimi-code/k3', thinkingEffort: 'high' }) + '\n',
    );
    // A session duplicated in two homes is ambiguous and must not be guessed.
    touch(path.join(homes.c1, 'projects', 'dup', 'sess-dup.jsonl'), '');
    touch(path.join(homes.c2, 'projects', 'dup', 'sess-dup.jsonl'), '');

    const deps = { findOwner: sessionOwner, canonical: canonicalClient };
    const items = [
      { id: 'w1:p1', client: 'claude', name: '一号' },
      { id: 'w1:p2', client: 'claude', name: '二号' },
      { id: 'w1:p3', client: 'antigravity-cli', name: 'ag2窗' },
      { id: 'w1:p4', client: 'codex', name: '无落盘codex' },
      { id: 'w1:p5', client: 'kimi', name: '无会话kimi' },
      { id: 'w1:p6', client: 'claude', name: '未知claude' },
      { id: 'w1:p7', client: 'claude', name: '冲突claude' },
      { id: 'w1:p8', client: 'mystery', name: '未知客户端' },
      { id: 'w1:p9', client: 'codex', name: '有落盘codex' },
      { id: 'w1:p10', client: 'kimi', name: '有落盘kimi' },
    ];
    const sessions = new Map([
      ['w1:p1', 'sess-c1'],
      ['w1:p2', 'sess-c2'],
      ['w1:p3', 'sess-a2'],
      ['w1:p4', 'sess-not-on-disk'],
      ['w1:p5', null],
      ['w1:p6', 'sess-missing'],
      ['w1:p7', 'sess-dup'],
      ['w1:p8', 'sess-x'],
      ['w1:p9', 'sess-cx'],
      ['w1:p10', 'sess-km'],
    ]);

    const out = enrichItems(items, sessions, registry, deps);
    assert.deepEqual(
      out.map((x) => [x.id, x.account, x.last?.said ?? null, x.model, x.effort]),
      [
        ['w1:p1', 'base-claude', '一号回复', 'claude-opus-5-5', 'high'],
        ['w1:p2', 'team-claude', '二号回复', 'claude-haiku-5-5', null],
        ['w1:p3', 'alt-agy', 'ag2 回复', 'gemini-4-neon', 'medium'],
        ['w1:p4', 'main-codex', null, null, null],
        ['w1:p5', 'main-kimi', null, null, null],
        ['w1:p6', null, null, null, null],
        ['w1:p7', null, null, null, null],
        ['w1:p8', null, null, null, null],
        ['w1:p9', 'main-codex', null, 'gpt-6.2-sol', 'high'],
        ['w1:p10', 'main-kimi', null, 'kimi-code/k3', 'high'],
      ],
    );
    // 上下文用量：认出会话文件的才去读，读的人报错也不影响别的字段
    const asked = [];
    const sized = enrichItems(items, sessions, registry, { ...deps, readUsage: (ask) => { asked.push([ask.client, ask.home, ask.sessionId]); if (ask.client === 'kimi') throw new Error('读不到'); return ask.client === 'codex' ? null : { used: 165_661 }; } });
    assert.deepEqual(sized.filter((x) => x.context !== null).map((x) => [x.id, x.context]), [['w1:p1', 165_661], ['w1:p2', 165_661], ['w1:p3', 165_661]]);
    assert.deepEqual(asked, [['claude', homes.c1, 'sess-c1'], ['claude', homes.c2, 'sess-c2'], ['agy', homes.a2, 'sess-a2'], ['codex', homes.cx, 'sess-cx'], ['kimi', homes.km, 'sess-km']]);
    assert.ok(out.every((x) => x.context === null));
    assert.deepEqual(resolveWindowAccount('claude', null, registry, deps), { account: null, file: null });
    assert.deepEqual(
      registryAccountsSummary(registry).map((a) => [a.id, a.command]),
      [
        ['base-claude', 'cc1'],
        ['team-claude', 'cc2'],
        ['main-agy', 'ag1'],
        ['alt-agy', 'ag2'],
        ['main-codex', 'cx1'],
        ['main-kimi', 'km1'],
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
