import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {contentDigest,proofMatches,verifyAndPublish} from '../lib/paseo-verification.mjs';
const moduleURL=new URL('../lib/paseo-verification.mjs',import.meta.url).href;
const wait=async fn=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error('fixture timeout');};
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'paseo-proof-')),directory=path.join(root,'install'),inputs=path.join(root,'inputs');
 fs.mkdirSync(directory);fs.mkdirSync(inputs);fs.writeFileSync(path.join(directory,'package.json'),'original package');
 for(const name of ['entry.cmd','settings.json','check.mjs'])fs.writeFileSync(path.join(inputs,name),'original '+name);
 const mark=path.join(directory,'verified.json');
 const snapshot=async()=>({runtime:await contentDigest(directory,{exclude:['verified.json']}),checks:await contentDigest(inputs)});
 const run=fn=>verifyAndPublish({directory,version:'test-version',snapshot,run:fn});
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
 return {root,directory,inputs,mark,snapshot,run};
}
test('verified recheck preserves exact live bytes and timestamp while running and on failure',async t=>{
 const e=fixture(t);await e.run(()=>0);const original=fs.readFileSync(e.mark),stamp=fs.statSync(e.mark).mtimeMs;
 let release;const gate=new Promise(r=>release=r);let ready=false;
 const pending=e.run(async()=>{ready=true;return gate;});await wait(()=>ready);
 assert.deepEqual(fs.readFileSync(e.mark),original);assert.equal(fs.statSync(e.mark).mtimeMs,stamp);
 release(1);await assert.rejects(pending,/失败/);
 assert.deepEqual(fs.readFileSync(e.mark),original);assert.equal(fs.statSync(e.mark).mtimeMs,stamp);
});
test('new installation remains unverified on failure and only full success generates a bound proof',async t=>{
 const e=fixture(t);await assert.rejects(e.run(()=>1));assert.equal(fs.existsSync(e.mark),false);
 let runs=0;const proof=await e.run(()=>{runs++;return 0;});assert.equal(runs,1);
 assert.equal(proofMatches(proof,'test-version',await e.snapshot()),true);
 assert.equal(proofMatches(proof,'new-version',await e.snapshot()),false);
 assert.equal(proofMatches({version:'test-version'},'test-version',await e.snapshot()),false);
});
test('installation, entry, configuration and checker changes cannot reuse an old proof',async t=>{
 for(const name of ['package.json','entry.cmd','settings.json','check.mjs']){
  const e=fixture(t),proof=await e.run(()=>0);
  fs.appendFileSync(path.join(name==='package.json'?e.directory:e.inputs,name),' changed');
  assert.equal(proofMatches(proof,'test-version',await e.snapshot()),false,name);
  let called=0;await assert.rejects(e.run(()=>{called++;return 1;}));assert.equal(called,1);
 }
});
test('inputs changing during a successful suite prevent publication',async t=>{
 for(const name of ['package.json','entry.cmd','settings.json','check.mjs']){
  const e=fixture(t);await e.run(()=>0);const original=fs.readFileSync(e.mark);
  await assert.rejects(e.run(()=>{fs.appendFileSync(path.join(name==='package.json'?e.directory:e.inputs,name),' changed');return 0;}),/变化/);
  assert.deepEqual(fs.readFileSync(e.mark),original);
 }
});
test('same-install concurrent checks serialize without touching the live marker',async t=>{
 const e=fixture(t);await e.run(()=>0);const original=fs.readFileSync(e.mark);let release,ready=false;
 const first=e.run(async()=>{ready=true;return new Promise(r=>release=r);});await wait(()=>ready);
 await assert.rejects(e.run(()=>assert.fail('concurrent suite must not run')),/已有自检/);
 assert.deepEqual(fs.readFileSync(e.mark),original);release(0);await first;
 assert.equal(proofMatches(JSON.parse(fs.readFileSync(e.mark)),'test-version',await e.snapshot()),true);
});
test('external credential replacement is preserved rather than overwritten',async t=>{
 const e=fixture(t);await e.run(()=>0);
 await assert.rejects(e.run(()=>{fs.writeFileSync(e.mark,'external winner');return 0;}),/其他进程/);
 assert.equal(fs.readFileSync(e.mark,'utf8'),'external winner');
});
test('unexpected process death preserves the credential and releases the installation lock',async t=>{
 const e=fixture(t);await e.run(()=>0);const original=fs.readFileSync(e.mark),ready=path.join(e.root,'ready');
 const code=`import fs from 'node:fs';import {verifyAndPublish} from ${JSON.stringify(moduleURL)};await verifyAndPublish({directory:${JSON.stringify(e.directory)},version:'test-version',snapshot:async()=>({runtime:'x',checks:'y'}),run:()=>{fs.writeFileSync(${JSON.stringify(ready)},'ready');return new Promise(()=>setInterval(()=>{},1000));}});`;
 const child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',code],{windowsHide:true,stdio:'ignore'});
 t.after(()=>{try{child.kill('SIGKILL');}catch{}});await wait(()=>fs.existsSync(ready));
 const exit=once(child,'exit');child.kill('SIGKILL');await exit;
 assert.deepEqual(fs.readFileSync(e.mark),original);await e.run(()=>0);
});
