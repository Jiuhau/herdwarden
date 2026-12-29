// 把一句话变成交给 AI 的任务：添加 Agent、自定义时间、改提示词。开窗那一步是假的，不会真开。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Dispatch } from '../app/dispatch.mjs';
import { Opener, promptTargets, windowName } from '../app/opener.mjs';
import { UserError } from '../app/util.mjs';

const ACCOUNTS = [{ id: 'team-claude', launcher: 'x', dispatch: 'auto' }, { id: 'main-dsh', launcher: 'x', dispatch: 'off' }, { id: 'no-launcher', dispatch: 'off' },
  { id: 'base-claude', command: 'cc1', launcher: 'x', dispatch: 'named', schedule: { text: '周五 自动；其他时间点名才用' } }];

function setup(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opener-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (name) => path.join(root, name).replaceAll('\\', '/');
  fs.writeFileSync(at('registry.json'), JSON.stringify({ clients: [], accounts: ACCOUNTS }));
  const settings = { registry: at('registry.json'), agents: at('agents'), manager: at('manager'), stateDir: at('state'), workDir: at('work'), schedulerMcp: at('mcp.mjs'),
    rules: null, rulesSection: '派活', guide: null, skillSections: ['选模型'], ...extra };
  const sent = [], focused = [];
  const opener = (reply = { paneId: 'w4:p9' }) => new Opener(settings, { focus: (pane) => { focused.push(pane); },
    runner: async (payload) => { sent.push(payload); if (reply instanceof Error) throw reply; return reply; } });
  return { at, settings, sent, focused, opener };
}

test('添加 Agent：开一次窗，把它调到前面，用户的话原样带上', async (t) => {
  const { opener, sent, focused, settings } = setup(t);
  assert.deepEqual(await opener().open({ account: 'team-claude', text: ' 再加一个 Claude 号 ' }), { ok: true, paneId: 'w4:p9' });
  assert.deepEqual([sent[0].account, sent[0].name, sent[0].cwd, focused], ['team-claude', '添加Agent·再加一个 Claude 号', settings.workDir, ['w4:p9']]);
  assert.match(sent[0].text, /用户的要求：「再加一个 Claude 号」。/);
});

test('自定义时间：写明哪个账号、现在怎么设、用哪条命令改，换行并成一行', async (t) => {
  const { at, opener, sent } = setup(t);
  await opener().open({ account: 'team-claude', schedule: 'base-claude', text: '晚上自动\n白天别用' });
  assert.deepEqual([sent[0].account, sent[0].name], ['team-claude', '自定义时间·cc1']);
  assert.ok(sent[0].text.includes('「晚上自动；白天别用」。现在的设置：周五 自动；其他时间点名才用。'));
  assert.ok(sent[0].text.includes(`node ${at('manager/window/bin/agents-registry.mjs')} set-schedule base-claude`));
  assert.ok(!sent[0].text.includes('\n'));
  await opener().open({ account: 'team-claude', schedule: 'main-dsh', text: 'x' }); // 没有自定义过的，写它现在的档位
  assert.ok(sent[1].text.includes('现在的设置：一直停用。'));
  for (const schedule of ['nobody', '', ['x'], 'no-launcher']) await assert.rejects(opener().open({ account: 'team-claude', schedule, text: 'x' }), UserError);
  assert.equal(sent.length, 2);
});

test('改提示词：点的是哪段就写哪段和它的文件，和派活页列的三段一一对应', async (t) => {
  const { at, settings, opener, sent } = setup(t);
  Object.assign(settings, { rules: at('rules.md'), guide: at('skill.md'), repo: at('source') });
  const listed = Object.entries(promptTargets(settings)), files = { rules: at('rules.md'), skill: at('skill.md'), tool: at('source/scheduler/mcp.mjs') };
  assert.deepEqual(listed.map(([key]) => key), ['rules', 'skill', 'tool']);
  for (const [key, [name]] of listed) {
    await opener().open({ account: 'team-claude', prompt: key, text: '界面的活\n优先 Claude' });
    const { name: title, text } = sent.at(-1);
    assert.equal(title, `改提示词·${name}`);
    assert.ok(text.includes('「界面的活；优先 Claude」'));
    assert.ok(text.includes(`要改的是：文件 ${files[key]}，`), key);
    assert.ok(!text.includes('\n'));
    assert.match(text, /难度和型号配不配、低额度先跳过、停用、点名/);
    assert.doesNotMatch(text, /额度下限/);
  }
  assert.deepEqual((await new Dispatch(settings, null).prompts()).map((p) => p.id), listed.map(([key]) => key));
  for (const prompt of ['nope', '', ['rules'], 'constructor']) await assert.rejects(opener().open({ account: 'team-claude', prompt, text: 'x' }), UserError);
  await assert.rejects(opener().open({ account: 'team-claude', prompt: 'rules', schedule: 'base-claude', text: 'x' }), UserError);
  assert.equal(sent.length, 3);
});

test('提示词的文件没配置时说明原因，不开窗', async (t) => {
  const { opener, sent } = setup(t);
  for (const prompt of ['rules', 'skill']) await assert.rejects(opener().open({ account: 'team-claude', prompt, text: 'x' }), /未配置该提示词文件路径/);
  assert.deepEqual(sent, []);
});

test('停用派活的账号照样能手动开', async (t) => {
  const { opener, sent } = setup(t);
  assert.deepEqual(await opener().open({ account: 'main-dsh', text: '加' }), { ok: true, paneId: 'w4:p9' });
  assert.equal(sent[0].account, 'main-dsh');
});

test('没写内容、太长、账号不对，都不开窗', async (t) => {
  const { opener, sent } = setup(t);
  for (const bad of [{ account: 'team-claude', text: '  ' }, { account: 'team-claude' }, { account: 'team-claude', text: 'x'.repeat(4001) },
    { account: 'no-launcher', text: '加' }, { account: 'nobody', text: '加' }, { account: ['team-claude'], text: '加' }]) {
    await assert.rejects(opener().open(bad), UserError);
  }
  assert.deepEqual(sent, []);
});

test('没做成时说清窗口留没留下，之后还能再试', async (t) => {
  const { opener, focused } = setup(t), ask = { account: 'team-claude', text: '加' };
  for (const [reply, want] of [[{ error: '没有工作区', paneId: null }, /打开窗口失败/], [{ error: '没送到', paneId: 'w4:p9' }, /窗口已打开但未确认收到指令/],
    [Object.assign(new Error('超时'), { code: 'TIMEOUT' }), /请先确认窗口是否已打开/], [new SyntaxError('bad json'), /请先确认窗口是否已打开/]]) {
    const one = opener(reply);
    await assert.rejects(one.open(ask), want);
    await assert.rejects(one.open(ask), want); // 没有卡在「上一个窗口还在打开」
  }
  assert.deepEqual(focused, []);
});

test('窗口名去掉命名工具不收的字符；装了新增 Agent 的技能就写它在哪', async (t) => {
  assert.equal(windowName('加个<b>\n新号' + '长'.repeat(40)), '添加Agent·加个 b 新号' + '长'.repeat(9));
  const { at, opener, sent } = setup(t);
  await opener().open({ account: 'team-claude', text: '加一个\n 再加一个' });
  assert.doesNotMatch(sent[0].text, /按技能|\n/);
  const skill = at('agents/skills/new-agent-init/SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '');
  await opener().open({ account: 'team-claude', text: '加' });
  assert.ok(sent[1].text.includes(`按技能 ${skill} 办。`));
});
