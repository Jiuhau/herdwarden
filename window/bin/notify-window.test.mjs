import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {queuedReceipt} from './dispatch-native-evidence.mjs';
import {agyScreen,kimiBusy,codexScreen,dim} from '../test/queue-screens.mjs';
import { deliver, popup } from './notify-window.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';

const EMPTY = { claude: '❯', codex: '› Ask Codex to do anything', kimi: '│ > │', agy: '>' };
const SOURCE = { claude: 'herdr:claude', codex: 'herdr:codex', kimi: 'herdr:kimi', agy: 'herdr:antigravity_cli' };
const OLD = 'old-session', NEW = 'new-session';

function rig(t, { client = 'claude', toastWorks = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const links = createHandoffLinks(path.join(root, 'links'));
  const agent = (pane, sessionId, kind = client) => ({ pane_id: pane, tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: 'term-' + pane,
    agent: kind, agent_session: { kind: 'id', agent: kind, source: SOURCE[kind], value: sessionId },
    agent_status: 'idle', interactive_ready: true, terminal_title_stripped: '主窗标题 ' + sessionId });
  const identity = (pane, sessionId, kind = client) => ({ paneId: pane, tabId: 'w1:t1', workspaceId: 'w1',
    terminalId: 'term-' + pane, client: kind, sessionId });
  const s = { agents: [agent('w1:p1', OLD)], screen: EMPTY[client], prompts: [], keys: [], toasts: [], slept: 0, confirms: true, clock: 1e12, toastWorks };
  const deps = {
    root: path.join(root, 'state'), links, now: () => s.clock,
    sleep: async (ms) => { s.slept += ms; s.onSleep?.(); },
    herdr: (group, cmd, id) => {
      if (s.down) throw Error('pipe closed');
      if (group === 'agent' && cmd === 'list') return { result: { agents: s.agents } };
      if (group === 'agent' && cmd === 'get') return { result: { agent: s.agents.find((a) => a.pane_id === id) } };
      if (group === 'tab') return { result: { tab: { label: '续1·主窗', pane_count: 1 } } };
      throw Error('unexpected ' + group + ' ' + cmd);
    },
    screen: () => s.screen,
    action: (group, cmd, pane, text) => {
      if (cmd !== 'prompt') { s.keys.push(text); return; }
      s.prompts.push({ pane, text });
    },
    cursor: () => (s.noLog ? null : { file: 'x' }),
    receipt: (kind, cursor, marker, text) => s.confirms && s.prompts.some((p) => p.text === marker + '\n' + text),
    queued: () => Boolean(s.queues && s.prompts.length), ended: () => Boolean(s.ended),
    show: (title, body) => { if (!s.toastWorks) return false; s.toasts.push(body); return true; },
  };
  const send = (key = 'k1', sessionId = OLD, more = {}) => deliver({ client, sessionId, text: '任务「查接口」做完了，用 inbox 取。', key, ...more }, deps);
  return { s, deps, send, links, agent, identity };
}

for (const client of Object.keys(EMPTY)) test(`空闲且输入框空：叫醒一次并核实收到（${client}）`, async (t) => {
  const { s, send } = rig(t, { client });
  assert.deepEqual(await send(), { how: 'woke', delivery: 'received', detail: '主窗已收到' });
  assert.equal(s.prompts.length, 1);
  assert.match(s.prompts[0].text, /^\[dispatch [0-9a-f-]{36}\]\n任务「查接口」/);
  assert.equal((await send()).how, 'woke');
  assert.equal(s.prompts.length, 1, '同一 key 只送一次');
  assert.equal(s.toasts.length, 0);
});

const BOX = (text = '') => `✶ Vibing…\n──────────\n❯ ${text}\n──────────\n  ⏵⏵ bypass permissions on · esc to interrupt`;
test('排队回执要对上本条，保留换行、暗色提示和日志完整性检查',t=>{
  const {deps}=rig(t);
  const file=path.join(path.dirname(deps.root),'native.jsonl');
  fs.writeFileSync(file,'');
  const st=fs.statSync(file,{bigint:true}),cursor={file,offset:0,identity:st.dev+'/'+st.ino};
  const marker='[dispatch abc]',text='马上停手',now=Date.now();
  const check=(client,screen,push=false)=>queuedReceipt(client,cursor,marker,now,screen,{},text,push);
  const steer=codexScreen([[marker,text]],{head:'Messages to be submitted after next tool call'});
  assert.equal(check('codex',steer),true);
  assert.equal(check('codex',steer.replace('abc','xyz')),false);
  const screen=kimiBusy([marker+' '+text]);
  assert.equal(check('kimi',screen),true);
  assert.equal(check('kimi',screen,true),false);
  assert.equal(check('kimi',kimiBusy([marker+' '+text],'↑ to edit · ctrl-s to steer'),true),true);
  fs.appendFileSync(file,JSON.stringify({type:'queue-operation',operation:'enqueue',timestamp:new Date(now).toISOString()})+'\n');
  assert.equal(check('claude',BOX()),false);
  const hint=BOX(dim('Press up to edit queued messages'));
  assert.equal(check('claude',hint),true);
  fs.appendFileSync(file,'{"type":"queue-operation"');
  assert.equal(check('claude',hint),false);
});
test('whenBusy：Claude 干活时排队送到；now 排上后再按一次立即送；用户在打字照样不送', async (t) => {
  const { s, send } = rig(t);
  Object.assign(s, { screen: BOX(), confirms: false, queues: true });
  s.agents[0].agent_status = 'working';
  assert.equal((await send('q', OLD, { whenBusy: 'queue' })).how, 'woke');
  assert.deepEqual([s.prompts.length, s.keys], [1, []]);
  // 排上以后输入框里出现灰色提示，不是用户打的字
  s.onSleep = () => { if (s.prompts.length === 2) s.screen = BOX('\x1b[0m\x1b[7mP\x1b[0m\x1b[2mress up to edit queued messages\x1b[0m'); s.confirms ||= s.keys.length > 0; };
  assert.equal((await send('n', OLD, { whenBusy: 'now' })).how, 'woke');
  assert.equal(s.prompts.length, 2); assert.equal(s.keys.length, 1);
  s.screen = BOX('半句');
  assert.equal((await send('d', OLD, { whenBusy: 'now' })).how, 'toast');
  assert.equal(s.prompts.length, 2);
});
for (const [client, screen, key] of [['agy',agyScreen([]),'ctrl+enter'],['kimi',kimiBusy([]),'ctrl+s'],
  ['codex',codexScreen([]),null],['claude',BOX(),'ctrl+x']]) test('忙时队列复查 '+client,async t=>{
  for(const change of ['queue','now','idle','consumed','switched','removed','typing','approval']){
    const {s,deps,send}=rig(t,{client});
    s.agents[0].agent_status='working';
    Object.assign(s,{screen,confirms:false});
    let calls=0;
    deps.queued=()=>{
      if(!calls++){
        if(change==='idle')s.agents[0].agent_status='idle';
        if(change==='approval')s.agents[0].agent_status='blocked';
        if(change==='switched')s.agents[0].agent_session.value=NEW;
        if(change==='typing')s.screen='草稿';
        if(change==='consumed')s.confirms=true;
        return true;
      }
      return change!=='removed';
    };
    const r=await send(change,OLD,{whenBusy:change==='queue'?'queue':'now'});
    assert.equal(r.how,'woke',change);
    assert.deepEqual(s.keys,change==='now'&&key?[key]:[],change);
  }
});
test('whenBusy：Codex 忙时画面不完整不送，主线这一轮已结束、在等后台子代理就送', async (t) => {
  const { s, send } = rig(t, { client: 'codex' });
  s.agents[0].agent_status = 'working';
  assert.equal((await send('a', OLD, { whenBusy: 'queue' })).how, 'toast');
  s.ended = true;
  assert.equal((await send('b', OLD, { whenBusy: 'queue' })).how, 'woke');
});

test('主窗忙：只弹一次桌面通知；同一 key 再调只试着叫醒', async (t) => {
  const { s, send } = rig(t);
  s.agents[0].agent_status = 'working';
  assert.equal((await send()).how, 'toast');
  assert.equal((await send()).how, 'toast');
  assert.equal(s.toasts.length, 1);
  assert.equal(s.prompts.length, 0);
  s.agents[0].agent_status = 'idle';
  assert.equal((await send()).how, 'woke');
  assert.equal((await send()).how, 'woke');
  assert.equal(s.prompts.length, 1);
  assert.equal(s.toasts.length, 1);
});

test('有草稿、等选择、刚开始打字：都不往输入框里送', async (t) => {
  const { s, send } = rig(t);
  s.screen = '❯ 我正在打的字';
  assert.equal((await send('draft')).how, 'toast');
  s.screen = EMPTY.claude; s.agents[0].agent_status = 'blocked';
  assert.equal((await send('blocked')).how, 'toast');
  s.agents[0].agent_status = 'idle';
  s.onSleep = () => { s.screen = '❯ 刚打的'; };
  assert.equal((await send('typing')).how, 'toast');
  assert.equal(s.prompts.length, 0);
  assert.equal(s.toasts.length, 3);
});

test('提交前最后一刻才打字也不送', async (t) => {
  const { s, deps, send } = rig(t);
  let reads = 0;
  deps.screen = () => (++reads > 2 ? '❯ 抢先打的字' : EMPTY.claude);
  assert.equal((await send()).how, 'toast');
  assert.equal(s.prompts.length, 0);
});

test('已续窗：顺着登记找到最新的窗，带回新会话；旧面板被别人占用也不送错', async (t) => {
  const { s, send, links, agent, identity } = rig(t);
  links.save({ from: identity('w1:p1', OLD), to: identity('w1:p2', 'mid-session'), role: 'main', handoff: 'x' });
  links.save({ from: identity('w1:p2', 'mid-session'), to: identity('w1:p3', NEW), role: 'main', handoff: 'y' });
  s.agents = [agent('w1:p1', 'someone-else'), agent('w1:p3', NEW)];
  const result = await send();
  assert.equal(result.how, 'woke');
  assert.deepEqual([result.sessionId, result.client, result.name], [NEW, 'claude', '续1·主窗']);
  assert.match(result.detail, /new-session/);
  assert.deepEqual(s.prompts.map((p) => p.pane), ['w1:p3']);
});

test('换窗途中先等，登记写好后送新窗；一直没换完就弹通知', async (t) => {
  const { s, send, links, agent, identity } = rig(t);
  const unlock = links.lock('w1:p1');
  s.onSleep = () => {
    if (s.slept < 4000 || s.agents.length > 1) return;
    links.save({ from: identity('w1:p1', OLD), to: identity('w1:p2', NEW), role: 'main', handoff: 'x' });
    s.agents.push(agent('w1:p2', NEW)); unlock();
  };
  assert.equal((await send()).how, 'woke');
  assert.deepEqual(s.prompts.map((p) => p.pane), ['w1:p2']);

  const other = rig(t);
  other.links.lock('w1:p1');
  const stuck = await other.send();
  assert.equal(stuck.how, 'toast');
  assert.match(stuck.detail, /正在换窗/);
  assert.equal(other.s.prompts.length, 0);
});

test('主窗已关、没有续窗：gone，只弹一次；窗口认不出会话时不说已关', async (t) => {
  const { s, send, agent } = rig(t);
  s.agents = [agent('w1:p9', 'other')];
  assert.equal((await send()).how, 'gone');
  assert.equal((await send()).how, 'gone');
  assert.equal(s.toasts.length, 1);
  s.agents = [{ ...agent('w1:p9', 'other'), agent_session: null }];
  assert.equal((await send('k2')).how, 'toast');
});

test('送出但没核实到：算 toast，同一 key 不再送第二遍', async (t) => {
  const { s, send } = rig(t);
  s.confirms = false;
  const first = await send();
  assert.equal(first.how, 'toast');
  assert.match(first.detail, /没核实到/);
  assert.equal(first.delivery, 'sending');
  s.confirms = true;
  const again = await send();
  assert.equal(again.how, 'toast');
  assert.equal(again.delivery, 'sending', '可能已经进去了，调用方别重发');
  assert.equal(s.prompts.length, 1);
  assert.equal(s.toasts.length, 1);
});

test('delivery 分得清送到没有：输入框有字是 blocked，正文可以按调用方给的上限放宽', async (t) => {
  const { s, deps } = rig(t);
  s.screen = '❯ 用户打了一半';
  const long = '很长的一段'.repeat(500); // 2500 字，默认上限 2000 收不下
  const args = { client: 'claude', sessionId: OLD, text: long, key: 'long' };
  await assert.rejects(deliver(args, deps), /过长/);
  const blocked = await deliver({ ...args, limit: 9000 }, deps);
  assert.equal(blocked.delivery, 'blocked');
  assert.equal(s.prompts.length, 0);
  s.screen = EMPTY.claude;
  const ok = await deliver({ ...args, key: 'long2', limit: 9000 }, deps);
  assert.equal(ok.delivery, 'received');
  assert.ok(s.prompts[0].text.endsWith(long));
  // 上限只按调用方这一次给的算，别的调用方照旧 2000
  await assert.rejects(deliver({ ...args, key: 'long3' }, deps), /过长/);
});

test('会话记录找不到就不送；Herdr 连不上弹通知；通知也弹不出就抛错并允许再试', async (t) => {
  const { s, send } = rig(t);
  s.noLog = true;
  assert.equal((await send('a')).how, 'toast');
  s.noLog = false; s.down = true;
  const down = await send('b');
  assert.equal(down.how, 'toast');
  assert.match(down.detail, /没送成/);
  s.toastWorks = false;
  await assert.rejects(send('c'), /桌面通知也没弹出/);
  s.down = false; s.toastWorks = true;
  assert.equal((await send('c')).how, 'woke');
});

test('同时来两次同一 key 只送一次；不同 key 各算各的', async (t) => {
  const { s, send } = rig(t);
  const both = await Promise.all([send(), send()]);
  assert.equal(s.prompts.length, 1);
  assert.ok(both.some((r) => r.how === 'woke'));
  assert.equal((await send('k2')).how, 'woke');
  assert.equal(s.prompts.length, 2);
});

test('参数不全直接报错', async (t) => {
  const { deps } = rig(t);
  await assert.rejects(deliver({ client: 'claude', sessionId: 'x', text: '', key: 'k' }, deps), /正文/);
  await assert.rejects(deliver({ client: 'claude', sessionId: 'x', text: 'a', key: '' }, deps), /key/);
  await assert.rejects(deliver({ client: 'claude', sessionId: '../x', text: 'a', key: 'k' }, deps), /会话编号/);
});

test('只弹桌面通知：同一 key 一次，没弹出可再试', async (t) => {
  const { s, deps } = rig(t, { toastWorks: false });
  const item = { title: '调度程序停下了', text: '试了 5 次没起来', key: 'guard-1' };
  await assert.rejects(popup(item, deps), /没弹出/);
  s.toastWorks = true;
  assert.equal(await popup(item, deps), true);
  assert.equal(await popup(item, deps), true);
  assert.equal(s.toasts.length, 1);
});
