import '../../../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {agentOf} from '../../../../src/agents/index.mjs';
import {queuedOnScreen} from './queued-screen.mjs';
import {agyRow, agyScreen, codexScreen, color, dim, kimiScreen, realScreen, WEEKLY} from '../../../test/queue-screens.mjs';

const codex=(...args)=>queuedOnScreen('codex',codexScreen(...args));
test('Codex queued follow-ups are read in full',()=>{
  assert.deepEqual(codex([['先跑测试'],['再看 B 文件']]),{texts:['先跑测试','再看 B 文件']});
  assert.deepEqual(codex([['第一行','第二行','第三行']]),{texts:['第一行\n第二行\n第三行']});
  assert.deepEqual(codex([['有空行','','隔一行']]),{texts:['有空行\n\n隔一行']});
  assert.deepEqual(codex([['照这样改','  缩进的一行']]),{texts:['照这样改\n  缩进的一行']});
  // 一轮结束再交的插话没有提示行，靠下面还留着提示位确认没被裁
  assert.deepEqual(codex([['评审完再改这里']],{head:'Messages to be submitted at end of turn',hint:false}),{texts:['评审完再改这里']});
  // 正文里碰巧有缩进的暗色行，和排队块隔着空行，不影响
  assert.deepEqual(codex([['先跑测试']],{above:['    缩进的代码','']}),{texts:['先跑测试']});
});
test('Codex soft wraps are joined back, a break that cannot be told apart is not',()=>{
  const wide='一'.repeat(36);
  assert.deepEqual(codex([[wide,'尾巴']],{rule:76}),{texts:[wide+'尾巴']});
  assert.deepEqual(codex([['please check the output of the very last command before going on','afterwards']],{rule:68}),
    {texts:['please check the output of the very last command before going on afterwards']});
  assert.deepEqual(codex([['x'.repeat(72),'yyy']],{rule:76}),{unread:true});
  assert.deepEqual(codex([['https://example.com/'+'a'.repeat(52)]],{rule:76}),{unread:true});
});
test('Codex queued text that is not fully on screen is never handed over',()=>{
  for (const [name,screen] of Object.entries({
    'more than three rows':codexScreen([['一','二','三','…']]),
    'pasted block':codexScreen([['看这段 [Pasted Content 2048 chars]']]),
    image:codexScreen([['[Image #1] 看图']]),
    'bottom clipped':codexScreen([['先跑测试']],{hint:false}),
    'top scrolled off':codexScreen([['先跑测试'],['再看 B']]).split('\n').slice(5).join('\n'),
    'an earlier section scrolled off':dim('  ↳ ')+dim('插一句')+'\n\n'+codexScreen([['先跑测试']]).split('\n').slice(4).join('\n'),
    'not taken by the running turn yet':codexScreen([['插一句']],{head:'Messages to be submitted after next tool call'}),
  })) assert.deepEqual(queuedOnScreen('codex',screen),{unread:true},name);
});
test('whatever sits in the row above the Codex input box does not hide the queue',()=>{
  const end={head:'Messages to be submitted at end of turn',hint:false};
  for (const tip of [WEEKLY,'',dim('Copied 24 chars to host clipboard'),color('136;136;136','↓ 12 more rows'),dim('Tip: use /compact')]) {
    assert.deepEqual(codex([['先跑测试']],{tip}),{texts:['先跑测试']});
    assert.deepEqual(codex([['先跑测试','第二行']],{...end,tip}),{texts:['先跑测试\n第二行']});
    assert.deepEqual(codex([['插一句']],{head:'Messages to be submitted after next tool call',tip}),{unread:true});
    assert.equal(codex([],{tip}),null);
  }
  // 提示位没了说明版面不够高，条目可能也被裁了
  assert.deepEqual(codex([['先跑测试']],{...end,tip:null}),{unread:true});
  // 夹着待答提问或不认识的行：看得出有排队，但不当读全
  for (const below of [[dim('  ? ')+'1 question','    \x1b[1m⇧←\x1b[0m'+dim(' to answer')],['  没见过的一行']])
    for (const options of [{},end]) assert.deepEqual(codex([['先跑测试']],{...options,below}),{unread:true});
});
test('real Codex screens',()=>{
  const steer=realScreen('codex-steer-waiting');
  assert.deepEqual(queuedOnScreen('codex',steer),{unread:true});
  assert.equal(queuedOnScreen('codex',realScreen('codex-idle-warning')),null);
  assert.equal(queuedOnScreen('codex',realScreen('codex-idle-after-queue')),null);
  // 同一块换成这轮结束再交的标题：真机折行拼回来和发出去的原文一样
  const held=steer.replace(/Messages to be submitted after next tool call.*$/m,'Messages to be submitted at end of turn');
  assert.deepEqual(queuedOnScreen('codex',held),{texts:['【窗口消息·来自 例1·示例·Abcde示例】测试排队二：这一句故意写得长一些，'+
    '用来看屏幕折行以后拼回来的原文和发出去的是不是一样，中间夹一点 English words and numbers 12345，再夹一个路径 '+
    'C:/tmp/demo-queue/sample-note-0000000.md，后面继续写一些中文把这一行撑过屏幕宽度，'+
    '这样就能看出折行的地方有没有多出空格或者少掉字，写到这里应该已经够长了，收到只回「收到二」。']});
});
test('real AGY screens',()=>{
  const text='【窗口消息·来自 例1·示例·Abcde示例】测试第二句：排队用的短句，收到只回「收到」。；这是第二行，看换行会不会丢。';
  assert.deepEqual(queuedOnScreen('agy',realScreen('agy-queued'),()=>[text]),{texts:[text]});
  assert.equal(queuedOnScreen('agy',realScreen('agy-idle'),()=>[]),null);
});
test('text in a Codex reply that looks like the queue is not a queue',()=>{
  const plain=codexScreen([['先跑测试']]).replaceAll(/\x1b\[[\d;]*m/g,'');
  assert.equal(queuedOnScreen('codex',plain),null);
  // 回复的项目符号也是暗的，条目不是
  const reply=dim('• ')+'Queued follow-up inputs\n  ↳ 先跑测试\n    ⇧← edit last queued message\n\n› Ask Codex to do anything\n';
  assert.equal(queuedOnScreen('codex',reply),null);
  assert.equal(queuedOnScreen('codex',codexScreen([])),null);
  // 思考过程整段都是暗的，标题也暗
  const thinking=dim('• Queued follow-up inputs')+'\n'+dim('  ↳ 先跑测试')+'\n\n\n› Ask Codex to do anything\n';
  assert.equal(queuedOnScreen('codex',thinking),null);
});

test('a Kimi queue is recognised but left to the client, which sends it by itself',()=>{
  for (const hint of ['↑ to edit · will send after current task','↑ to edit · ctrl-s to steer immediately',
    '6 queued · ↑ to edit · will send after compaction'])
    assert.deepEqual(queuedOnScreen('kimi',kimiScreen(['先跑测试'],hint)),{unread:true},hint);
  assert.equal(queuedOnScreen('kimi',kimiScreen([])),null);
  const quoted=kimiScreen(['先跑测试']).replaceAll(/\x1b\[[\d;]*m/g,'');
  assert.equal(queuedOnScreen('kimi',quoted),null,'正文引用');
});

test('agy rows count only when its own log still has the text waiting',()=>{
  const screen=(rows,options)=>agyScreen(rows.map(row=>agyRow(row)),options);
  const waiting=['先跑测试','第一行\n第二行'];
  assert.deepEqual(queuedOnScreen('agy',screen(waiting),()=>[...waiting]),{texts:waiting},'屏幕只画首行，全文取自日志');
  assert.deepEqual(queuedOnScreen('agy',agyScreen([agyRow('先跑测试')+' (ctrl+enter to send immediately)']),()=>['先跑测试']),{texts:['先跑测试']});
  // 折叠的思考行也用同一个符号
  assert.equal(queuedOnScreen('agy',screen(['Thought for 3s']),()=>[]),null);
  assert.equal(queuedOnScreen('agy',screen(['Thought for 3s']),()=>null),null);
  assert.deepEqual(queuedOnScreen('agy',screen(['Thought for 3s','先跑测试']),()=>['先跑测试']),{texts:['先跑测试']});
  // 日志里有、屏幕上没有：已经退回输入框了
  assert.equal(queuedOnScreen('agy',screen([]),()=>['先跑测试']),null);
  assert.deepEqual(queuedOnScreen('agy',screen(['先跑测试'],{hint:true}),()=>null),{unread:true});
  assert.deepEqual(queuedOnScreen('agy',screen(['先跑测试','(attached media)','再看 B']),()=>['先跑测试','再看 B']),{unread:true});
  assert.equal(queuedOnScreen('agy',agyScreen(['Press up to edit queued messages'])),null,'正文引用');
});
test('the agy log gives back exactly what was typed and not sent',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agy-log-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const transcript=path.join(root,'brain','S1','.system_generated','logs','transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript),{recursive:true});fs.mkdirSync(path.join(root,'log'));
  fs.writeFileSync(transcript,'{}\n');
  const file=path.join(root,'log','cli-20261223_100000.log');
  const typed=text=>'I1223 10:00:00.000000  1 input_loop.go:151] HandleUserInput called with text: '+JSON.stringify(text);
  const sent=(id='S1',mid='')=>'I1223 10:00:00.000000  1 x.go:1] Forwarding '+mid+'user message '+(mid && 'immediately ')+'to conversation '+id+' (items=1, media=0)';
  const flush='I1223 10:00:00.000000  1 input_loop.go:637] Auto-flush: sending 1 queued input(s) (combinedLength=9, media=0, oneShotModel="")';
  const failed='W1223 10:00:00.000000  1 input_loop.go:640] Auto-flush SendUserMessage failed, restoring 1 pending input(s): x';
  const waiting=(...lines)=>{fs.writeFileSync(file,lines.join('\n')+'\n');return agentOf('agy').window.queuedInLog(transcript,'S1');};
  assert.deepEqual(waiting(typed('开工'),sent(),typed('第一行\n第二行'),typed('再来')),['第一行\n第二行','再来']);
  assert.deepEqual(waiting(typed('开工'),sent(),typed('排队'),flush,sent()),[]);
  assert.deepEqual(waiting(typed('开工'),sent(),typed('排队'),flush,typed('新的'),sent()),['新的']);
  assert.deepEqual(waiting(typed('开工'),sent(),typed('插话'),sent('S1','mid-turn ')),[]);
  assert.deepEqual(waiting(typed('开工'),sent(),typed('排队'),flush,failed),['排队']);
  assert.equal(waiting(typed('开工'),sent('S2'),typed('排队')),null,'别的会话');
  assert.equal(waiting(typed('开工'),sent('S2'),typed('x] Forwarding user message to conversation S1')),null,'原文里的字不算');
  waiting(typed('开工'),sent());
  fs.copyFileSync(file,path.join(root,'log','cli-20261223_110000.log'));
  assert.equal(agentOf('agy').window.queuedInLog(transcript,'S1'),null,'两个进程都在这个会话，拿不准');
  fs.rmSync(path.join(root,'log'),{recursive:true});
  assert.equal(agentOf('agy').window.queuedInLog(transcript,'S1'),null);
});
test('unknown layouts and Claude are left to the existing rules',()=>{
  for (const client of ['codex','kimi','agy','claude'])
    for (const screen of [null,'','PS C:\\project> ','› Ask Codex to do anything','│ >  │','>']) assert.equal(queuedOnScreen(client,screen),null);
});
