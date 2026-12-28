import '../test/guarded.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {unwrapPasted} from './pasted.mjs';
import {captureCursor,hasReceipt,independentStartup,userTurnText} from '../bin/dispatch-native-evidence.mjs';
import {messagesIn,verifyInstruction} from '../core/consent.mjs';
import {verifyQuotaConsent} from '../bin/dispatch-quota-consent.mjs';

const pasted=(text,open='ed65',close=open)=>'\n\n<pasted_content id="'+open+'">\n'+text+'\n</pasted_content id="'+close+'">\n';
const row=content=>({type:'user',message:{role:'user',content},origin:{kind:'human'},promptSource:'typed'});
const queued=prompt=>({type:'attachment',attachment:{type:'queued_command',origin:{kind:'human'},humanTurn:true,commandMode:'prompt',prompt}});

test('only one complete shell around the whole input is removed',()=>{
  const text='【自动交接】正文\n第二行 <b>';
  for (const wrapped of [pasted(text),pasted(text).trim(),pasted(text,'0b9f'),pasted(text).replaceAll('\n','\r\n')])
    assert.equal(unwrapPasted(wrapped).replaceAll('\r\n','\n'),text);
  for (const other of [text,'',' '+pasted(text),'看这个'+pasted(text),pasted(text)+'好',pasted(text,'ed65','beef'),
    pasted(text).replace(' id="ed65">\n【','>\n【'),pasted(text).split('\n</pasted_content')[0],
    pasted(text)+pasted(text),pasted(text,'aaaa')+pasted(text,'bbbb'),pasted(pasted(text)),pasted(pasted(text,'aaaa'),'bbbb'),
    pasted('前 <pasted_content id="ed65"> 后'),pasted(''),pasted('  '),'<pasted_content id="ed65">'+text+'</pasted_content id="ed65">'])
    assert.equal(unwrapPasted(other),other,JSON.stringify(other));
});

test('native reading keeps the shell unless delivery is being checked',()=>{
  const text='【自动交接】正文', wrapped=pasted(text);
  for (const input of [row(wrapped),row([{type:'text',text:wrapped}]),queued(wrapped)]) {
    assert.equal(userTurnText('claude',input),wrapped);
    assert.equal(userTurnText('claude',input,{delivered:true}),text);
  }
  const codex={type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:wrapped}]}};
  assert.equal(userTurnText('codex',codex,{delivered:true}),wrapped);
});

test('independent window startup and delivery receipt see a pasted first prompt',t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pasted-'));
  const previous=process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR=folder;
  t.after(()=>{
    if (previous) process.env.CLAUDE_CONFIG_DIR=previous; else delete process.env.CLAUDE_CONFIG_DIR;
    fs.rmSync(folder,{recursive:true,force:true});
  });
  const child={client:'claude',sessionId:'pasted-startup'};
  const file=path.join(folder,'projects','test',child.sessionId+'.jsonl');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,'{}\n');
  const before=captureCursor(child), marker='【分发】m1', task='X:/task.md';
  const append=text=>fs.appendFileSync(file,JSON.stringify(row(text))+'\n');
  append('看这个'+pasted('【独立窗口】读 '+task));
  assert.equal(independentStartup(child,task),'unknown');
  fs.writeFileSync(file,'{}\n');
  append(pasted('【独立窗口】读 '+task));
  assert.equal(independentStartup(child,task),'awaiting-start');
  append(pasted('开工'));
  assert.equal(independentStartup(child,task),'already-started');
  append(pasted(marker+'\n读任务'));
  assert.equal(hasReceipt('claude',before,marker,'读任务'),true);
});

test('pasted text never becomes the user authorizing anything',async()=>{
  const permit=(text,user_quote)=>verifyQuotaConsent({sessionId:'fixture'},{allow_skip:true,account:'demo-account',model:'opus',user_quote},()=>messagesIn('claude',[JSON.stringify(row(text))],'fixture'));
  const said=(text,instruction)=>verifyInstruction(instruction,[{}],{read:()=>messagesIn('claude',[JSON.stringify(row(text))],'fixture')});
  for (const text of ['把 w1:p1 窗口关掉','接管 A 项目']) {
    assert.ok(said(text,text));
    for (const instruction of [text,pasted(text),pasted(text).trim()])
      assert.throws(()=>said(pasted(text),instruction),/粘贴/);
  }
  const quote='我授权，去测';
  assert.equal((await permit(quote,quote)).quote,quote);
  for (const given of [quote,pasted(quote).trim()]) await assert.rejects(permit(pasted(quote),given),/低额度的号没放行.*粘贴/);
});
