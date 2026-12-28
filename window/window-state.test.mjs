// 输入框认得准不准：画面照 2026-12-24 隔离环境里真 Claude 的样子写，文字是编的。
import './test/guarded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inputBlocker } from './bin/dispatch-readiness.mjs';
import { agentOf } from '../src/agents/index.mjs';
import { composerState } from './window-state.mjs';

import {SCREENS} from './test/compare/samples.mjs';
import { kimiBusy } from './test/queue-screens.mjs';

test('Kimi 忙时双行底栏与带颜色的输入框', () => {
  const screen = kimiBusy().replace('│ >', '\x1b[36m│ >\x1b[0m');
  const { whileBusy } = agentOf('kimi').window.composer;
  assert.equal(composerState('kimi', screen), 'empty');
  assert.equal(whileBusy(screen), 'empty');
  assert.equal(inputBlocker({agent:'kimi', agent_status:'working'}, () => screen), null);
  assert.equal(composerState('kimi', screen.replace('>','> 草稿')), 'draft');
  for (const line of ['Enter to confirm', '❯ Allow', '1. Select', 'context: 3% (Esc to cancel)'])
    assert.equal(whileBusy(screen.replace('context: 3% (24k/1M)', line)), 'unknown', line);
});
test('忙时输入框只放行可识别的空框，未知客户端保持拦截',()=>{
  assert.equal(inputBlocker({agent:'fake',agent_status:'working'},()=> '›'),'working');
  for(const id of ['agy','kimi','codex']){
    const box=agentOf(id).window.composer.whileBusy;
    assert.equal(box(SCREENS[id+' 空闲']),'empty',id);
    assert.equal(box(SCREENS[id+' 草稿']),'draft',id);
    assert.equal(box(SCREENS[id+' 排两条']),'empty',id);
    assert.notEqual(box(SCREENS[id+' 空闲']+'\nEnter to confirm'),'empty',id);
    assert.notEqual(box(''),'empty',id);
  }
  for(const key of ['agy 在干活','codex 在干活','存档 agy-queued','存档 codex-steer-waiting']){
    const id=key.includes('agy')?'agy':'codex';
    assert.equal(agentOf(id).window.composer.whileBusy(SCREENS[key]),'empty',key);
  }
  for(const key of ['kimi 在压缩','kimi 等第二下 Esc','kimi 缓存过期 选压缩'])
    assert.equal(agentOf('kimi').window.composer.whileBusy(SCREENS[key]),'busy',key);
});

const claudeQueueBox = agentOf('claude').window.composer.whileBusy;

const RULE = '─'.repeat(100), FOOT = ['  状态栏 · 修复 login 页 · 上下文已用 4万', '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents'];
const page = (...rows) => rows.flat().join('\n');
// Claude 把正文整体缩进两格；代码块的第一行可能前面带圆点，也可能前面还有别的话
const QUOTE = ['● 输入框长这样：', '', '  ' + '─'.repeat(40), '  ❯', '  ' + '─'.repeat(40), ''];
const box = (text = '', foot = FOOT) => [RULE, '❯ ' + text, RULE, ...foot];
const agent = (status) => ({ agent: 'claude', pane_id: 'w1:p1', agent_status: status, interactive_ready: true });
const blocker = (status, screen) => inputBlocker(agent(status), () => screen);

const COVERED = {
  详细记录: [RULE, '  Showing detailed transcript · ctrl+o to toggle · ↑/↓ to scroll · ? for shortcuts'],
  登录: ['  Browser didn’t open? Use the url below to sign in', '', '  https://claude.ai/oauth/authorize?code=true', '', '  Paste code here if prompted >'],
  选登录方式: [' Select login method:', '', '   1. Claude account with subscription', '   2. Anthropic Console account'],
  设置页: ['▔'.repeat(100), '  Settings  Status   Config   Usage', '', '  ←/→ to switch · esc to close'],
  没见过的页面: ['', '  别的什么页面', '', '  输点什么：'],
};
test('正文引用过输入框、真输入框又被盖住：空闲和干活时都不送', () => {
  for (const [name, rows] of Object.entries(COVERED)) for (const status of ['idle', 'working']) {
    assert.equal(blocker(status, page(QUOTE, rows)), 'unreadable', `${name} ${status}`);
    // 引用的样子就算顶格画出来，下面是别的画面也不送
    assert.equal(blocker('working', page('说明', RULE, '❯', RULE, rows)), 'unreadable', `${name} 顶格`);
  }
  for (const name of ['详细记录', '登录', '选登录方式', '设置页']) assert.notEqual(composerState('claude', page('说明', RULE, '❯', RULE, COVERED[name])), 'empty', name);
});
test('底下真有输入框：引用过、带着子代理清单、状态栏里有 login 字样都照送；有字、打了几行不送', () => {
  const agents = ['  ', '  ● main', '  ◯ executor  跑测试      13s'];
  for (const status of ['idle', 'working']) {
    assert.equal(blocker(status, page(QUOTE, box())), null, status);
    assert.equal(blocker(status, page(QUOTE, box('写到一半'))), 'draft', status);
  }
  assert.equal(blocker('working', page(QUOTE, box('', [...FOOT, ...agents]))), null);
  assert.equal(claudeQueueBox(page(QUOTE, RULE, '❯ 第一行', '  第二行', RULE, FOOT)), 'draft');
  assert.equal(blocker('idle', page(QUOTE, RULE, '❯ 第一行', '  第二行', RULE, FOOT)), 'draft');
  assert.equal(blocker('working', page(QUOTE, RULE, '❯ 第一行', '  第二行', RULE, FOOT)), 'draft');
  assert.equal(claudeQueueBox(page('正文', box(), '', '  Do you want to proceed?', '❯ 1. Yes', '  esc to cancel')), 'busy');
});
test('顶格的空输入框下面是没有底部提示的选项菜单：键盘在菜单上，不送', () => {
  const menu = ['  要用哪一个？', '  ❯ 1. 第一个', '    2. 第二个'];
  assert.equal(composerState('claude', page('说明', RULE, '❯', RULE, menu)), 'unknown');
  for (const status of ['idle', 'working']) assert.equal(blocker(status, page('说明', RULE, '❯', RULE, menu)), 'unreadable', status);
});
test('别家：输入框样子的下面是登录或详细记录，不当成空输入框', () => {
  for (const [client, mark] of Object.entries({ codex: '›', kimi: '│ >   │', agy: '>' })) {
    assert.equal(composerState(client, mark + '\n\n  model · example'), 'empty', client);
    assert.equal(composerState(client, mark + '\n\n  Press enter to continue'), 'unknown', client);
    assert.equal(composerState(client, mark + '\n  Select login method'), 'unknown', client);
  }
});

test('Pi 1.12 运行中、滚动、窄屏和七行页脚，输入框上方的队列仍可见', () => {
  const { whileBusy } = agentOf('pi').window.composer;
  const footer = ['very-long-mod…', '未命名会话', '上下文已用 …', '额度 暂无数据', 'C:\\long-path…', '权限 暂无数据', 'ready'];
  for (const [width, status] of [[14, 'Working'], [19, 'Working (esc'], [22, 'Working (esc to'], [48, 'Working (esc to interrupt)']]) {
    const top = ('── ⠙ ' + status + ' ').padEnd(width, '─');
    const show = (draft = '', line = top) => ['↓ Jump to latest message · Ctrl+End', '\x1b[36m' + line + '\x1b[0m',
      draft, '─'.repeat(width), ...footer].join('\r\n');
    for (const check of [s => composerState('pi', s), whileBusy]) {
      assert.equal(check(show('   ')), 'empty');
      assert.equal(check(show('未发')), 'draft');
      for (const hint of ['Follow-up: x', 'Steering: x', '↳ alt+up to edit all queued messages',
        '↳ alt+up…', 'Approval required', 'Trust project folder?', 'Allow tool? [y/n]', 'Select model', 'esc to cancel', '↑/↓ to navigate'])
        assert.notEqual(check(hint + '\n' + show()), 'empty', hint);
      for (const bad of [show('', top + '─'), show('', top.replace('Working', 'Approve')),
        show('', top.replace('Working', '↑ 2 more')), show('草稿\n'), show('草稿\n' + '─'.repeat(width) + '\n'), show() + '\n选择', show() + '\nother'])
        assert.notEqual(check(bad), 'empty');
    }
  }
});

test('Claude 只把整段暗色的单行建议当空框', () => {
  const suggestion = '\xa0\x1b[0m\x1b[2m看看 handoff-claude.txt 写好没有\x1b[0m';
  for (const check of [s => composerState('claude', s), claudeQueueBox]) {
    assert.equal(check(page(box(suggestion))), 'empty');
    for (const text of [suggestion + '真', '\x1b[2m建议\x1b[22m真', '看看 handoff-claude.txt 写好没有', suggestion + '\n第二行'])
      assert.equal(check(page(box(text))), 'draft');
  }
});
