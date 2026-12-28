import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { makeEnv, until, sleep, alive } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { claimQuotaConsent } from '../lib/shared.mjs';
import { createHandoffLinks } from '../../window/skills/handoff/scripts/handoff-links.mjs';
import { HANDOFF_ROOT } from '../../window/bin/window-identity.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';

let e, s, notes, n = 0;
before(async () => { e = await makeEnv({ tickMs: 400, autoSwitch: false }); notes = new RecordingNotifier(); s = await new Scheduler(e.settings, { notifier: notes, quotaConsentRoot: e.root }).start(); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const job = (prompt, extra = {}) => ({ requestId: 'r' + ++n, parent: 'main-1', parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...extra });
const go = async (prompt, extra) => (await s.dispatch(job(prompt, extra))).id;
const ended = (id, ms) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const session = (id) => until(() => s.store.session(id), 20_000, '会话');
const child = (account) => until(() => e.calls(account).findLast((c) => c.child)?.child, 20_000, '子进程');

test('单次低额度授权端到端：原话、路由入账，幂等，无授权和伪造原话拒绝', async () => {
  const q=JSON.parse(fs.readFileSync(e.settings.quota,'utf8'));
  q.accounts['c-two'].windows[1].remainingPercent=5.71;
  q.accounts['c-two'].windows[1].resetsAt=Date.now()+864e5;
  fs.writeFileSync(e.settings.quota,JSON.stringify(q));
  const spec=job('ECHO 授权离线验证',{account:'c-two',chosenBy:'user',allowSkip:true,userQuote:'我授权了 去测'});
  s.readQuotaUser=()=>[{source:'user',id:'native-turn',at:1,text:spec.userQuote,typed:spec.userQuote}];
  try {
    // Older Herdr writers use exactly this marker layout, with a different key.
    const old = {account:'c-two',model:'haiku',quote:spec.userQuote,userTurn:'old-herdr-turn',sessionId:spec.parent};
    assert.equal(claimQuotaConsent(old,'legacy-herdr-key','old-request',e.root),true);
    s.readQuotaUser=()=>[{source:'user',id:old.userTurn,at:1,text:spec.userQuote,typed:spec.userQuote}];
    await assert.rejects(s.dispatch(spec),{code:'QUOTA_AUTH_USED'});
    s.readQuotaUser=()=>[{source:'user',id:'native-turn',at:1,text:spec.userQuote,typed:spec.userQuote}];
    await assert.rejects(s.dispatch({...spec,allowSkip:false}),{code:'QUOTA'});
    await assert.rejects(s.dispatch({...spec,userQuote:'我授权使用账号但这是伪造的原话'}),/原话|没有这句话/);
    await assert.rejects(s.dispatch({...spec,model:'nonexistent'}),{code:'MODEL'});
    // Reserve, then simulate an interrupted SQL write. The same request can
    // recover without giving a different request (or Herdr) the old permission.
    const insert=s.store.insert;
    s.store.insert=function(table,row){ if(table==='tasks' && row.request_id===spec.requestId) throw Error('模拟记账失败'); return insert.call(this,table,row); };
    try { await assert.rejects(s.dispatch(spec),/模拟记账失败/); }
    finally { s.store.insert=insert; }
    await assert.rejects(s.dispatch({...spec,requestId:'another-before-commit'}),{code:'QUOTA_AUTH_USED'});
    const receipts=await Promise.all([s.dispatch(spec),s.dispatch(spec)]);
    const r=receipts.find(receipt=>!receipt.duplicate);
    assert.ok(r); assert.equal(receipts.filter(receipt=>receipt.duplicate).length,1); assert.equal(receipts[0].id,receipts[1].id);
    assert.equal(r.account,'c-two');
    assert.equal((await s.dispatch(spec)).duplicate,true);
    await assert.rejects(s.dispatch({...spec,requestId:'another-authorization-request'}),{code:'QUOTA_AUTH_USED'});
    await assert.rejects(s.dispatch({...spec,model:'sonnet',effort:'high'}),{code:'DUPLICATE'});
    const event=JSON.parse(s.store.lastEvent(r.id,'dispatched').data);
    assert.equal(event.skipAuthorization.quote,spec.userQuote);
    assert.equal(event.skipAuthorization.account,'c-two');
    assert.equal(event.skipAuthorization.model,'haiku');
    assert.equal(event.skipAuthorization.userTurn,'native-turn');
    assert.equal(claimQuotaConsent(event.skipAuthorization,'legacy-herdr-key','herdr-after-scheduler',e.root),false);
    assert.equal((await ended(r.id)).reason,'done');
  } finally {delete s.readQuotaUser;e.quota();}
});

test('低额度单次授权：接手的前任窗口里说的话也认，没接手的不认', async () => {
  assert.ok(path.resolve(HANDOFF_ROOT).startsWith(path.resolve(process.env.HERDWARDEN_HOME)), '登记写在测试目录里');
  const q=JSON.parse(fs.readFileSync(e.settings.quota,'utf8'));
  q.accounts['c-two'].windows[1].remainingPercent=5.71;
  q.accounts['c-two'].windows[1].resetsAt=Date.now()+864e5;
  fs.writeFileSync(e.settings.quota,JSON.stringify(q));
  const seat=(pane,sessionId)=>({paneId:'w7:p'+pane,tabId:'w7:t1',workspaceId:'w7',terminalId:'term-'+pane,client:'claude',sessionId});
  const quote='就用那个低额度的号', spec=job('ECHO 前任说的',{parent:'next-1',account:'c-two',chosenBy:'user',allowSkip:true,userQuote:quote});
  s.readQuotaUser=(w)=>w.sessionId==='before-1'?[{source:'user',id:'before-turn',at:1,text:quote,typed:quote}]:[{source:'user',id:'other',at:2,text:'进度怎么样',typed:'进度怎么样'}];
  try {
    await assert.rejects(s.dispatch(spec),/没有这句话/);
    createHandoffLinks().save({from:seat(1,'before-1'),to:seat(2,'next-1'),role:'main',handoff:'X:/交接.md'});
    const r=await s.dispatch(spec);
    assert.equal(JSON.parse(s.store.lastEvent(r.id,'dispatched').data).skipAuthorization.sessionId,'before-1');
    assert.equal((await ended(r.id)).reason,'done');
  } finally {delete s.readQuotaUser;e.quota();}
});

test('低额度改派也遵守共同消费标记，拒绝时原排队任务不动', async () => {
  const q=JSON.parse(fs.readFileSync(e.settings.quota,'utf8'));
  q.accounts['c-two'].windows[1].remainingPercent=5.71;
  q.accounts['c-two'].windows[1].resetsAt=Date.now()+864e5;
  fs.writeFileSync(e.settings.quota,JSON.stringify(q));
  const dir=path.join(e.work,'allow-skip-reassign'), a=await go('SLOW 60',{paths:[dir]});
  const b=await s.dispatch(job('ECHO 改派授权',{paths:[dir]}));
  const spec={task:b.id,account:'c-two',client:'claude',model:'haiku',effort:'none',chosenBy:'user',allowSkip:true,userQuote:'我授权了 去测',reason:'测试',by:'main-1'};
  const permit={account:spec.account,model:spec.model,quote:spec.userQuote,userTurn:'old-herdr-reassign',sessionId:spec.by};
  try {
    assert.equal(b.status.code,'queued');
    assert.equal(claimQuotaConsent(permit,'legacy-herdr-reassign','existing-herdr',e.root),true);
    s.readQuotaUser=()=>[{source:'user',id:permit.userTurn,at:1,text:spec.userQuote,typed:spec.userQuote}];
    await assert.rejects(s.reassign(spec),{code:'QUOTA_AUTH_USED'});
    assert.equal(s.store.task(b.id).account,b.account);
    s.readQuotaUser=()=>[{source:'user',id:'new-reassign-turn',at:1,text:spec.userQuote,typed:spec.userQuote}];
    assert.equal((await s.reassign(spec)).account,'c-two');
    assert.equal(claimQuotaConsent({...permit,userTurn:'new-reassign-turn'},'herdr-after','other',e.root),false);
  } finally {delete s.readQuotaUser; e.quota(); await s.stopTask({task:a}); await ended(b.id);}
});

test('Kimi 档位由目标模型声明，单任务 Low 到达 ACP 子进程，不影响下一任务', async () => {
  const fixture = await makeEnv();
  const account = fixture.registry.accounts.find(a => a.client === 'kimi');
  const client = fixture.registry.clients.find(c => c.id === 'kimi');
  const config = path.join(account.home, 'config.toml');
  const source = [
    'default_model="local/k3"', '[thinking]', 'effort="high"',
    '[providers.test]', 'type="kimi"',
    '[models."local/k3"]', 'provider="test"', 'support_efforts=["low","high","max"]', 'default_effort="max"',
    '[models."local/plain"]', 'provider="test"',
    '[providers.other]', 'type="openai"',
    '[models."other/foreign"]', 'provider="other"', 'support_efforts=["low","high"]',
  ].join('\n');
  fs.writeFileSync(config, source);
  client.modelSource = 'kimi-config';
  fixture.saveRegistry();
  const scheduler = new Scheduler(fixture.settings, { notifier: new RecordingNotifier() });
  const submit = async pick => {
    const task = await scheduler.dispatch(job('ECHO test', { ...pick, cwd:fixture.work }));
    return until(() => {
      const result = scheduler.result({ task:task.id });
      return result.reason && !scheduler.store.openRun(task.id) && result;
    });
  };
  try {
    await scheduler.start();
    const models = scheduler.accounts.options().find(o => o.client === 'kimi').models;
    assert.deepEqual(models.map(m => m.efforts), [['low','high','max'], [], []]);
    assert.equal(models[0].preferredEffort, 'high');
    assert.equal(models[0].defaultEffort, 'max');
    const pick = { client:'kimi', model:'local/k3', effort:'low' };
    await assert.rejects(submit({ ...pick, effort:'medium' }), { code:'EFFORT' });
    const result = await submit(pick);
    assert.equal(result.reason, 'done', result.detail);
    assert.equal(fixture.calls(account.id).findLast(c => c.call === 'start').kimiEffort, 'low');
    assert.equal((await submit({ ...pick, model:'local/plain', effort:'none' })).reason, 'done');
    assert.equal(fixture.calls(account.id).findLast(c => c.call === 'start').kimiEffort, undefined);
    assert.equal(fs.readFileSync(config, 'utf8'), source);
  } finally {
    await scheduler.stop({ force:true });
    fixture.clean();
  }
});

test('派活做完，取到结果，进收件箱并通知', async () => {
  const id = await go('ECHO 你好'), r = await ended(id);
  assert.equal(r.reason, 'done'); assert.equal(r.text, 'FAKE-REPLY 你好');
  assert.equal(r.status.label, '做完');
  assert.ok(s.inbox({ parent: 'main-1' }).some((i) => i.task === id && i.kind === 'done'));
  await until(() => notes.sent.some((x) => x.sessionId === 'main-1' && /「任务\d+」做完/.test(x.text)));
  assert.ok(s.detail({ task: id }).processes.length >= 2);
  const p = await s.process({ task: id.slice(0, 8) }); assert.ok(p.entries.some((x) => x.type === 'assistant_message'));
});

test('ACP 客户端错误收尾记出错并通知原文，正常提到 404 仍做完', async () => {
  const error = '⚠ NOT_FOUND (code 404): Requested entity was not found.';
  for (const [client, model, effort] of [['agy', 'gemini-fake', 'high'], ['kimi', 'k3', 'none']]) {
    const pick = { client, model, effort, parent: 'error-' + client };
    const id = await go('CLIENT-ERROR', pick), r = await ended(id);
    assert.equal(r.reason, 'failed');
    assert.equal(r.text, error);
    assert.equal(r.status.label, '出错');
    assert.ok(s.inbox({ parent: pick.parent }).some((i) => i.task === id && i.kind === 'failed' && i.summary.includes(error)));
    await until(() => notes.sent.some((x) => x.sessionId === pick.parent && x.text.includes('出错') && x.text.includes(error)));
    assert.equal((await ended(await go('ECHO 已修复接口 404，测试通过', pick))).reason, 'done');
  }
});

test('重复请求不重派，同编号换内容会被拒', async () => {
  const j = job('ECHO 一次'), a = await s.dispatch(j), b = await s.dispatch(j);
  assert.equal(a.id, b.id); assert.equal(b.duplicate, true);
  await assert.rejects(s.dispatch({ ...j, prompt: '别的' }), { code: 'DUPLICATE' });
  await ended(a.id);
});

test('插话「当前步骤后」并进同一轮；同编号不重发', async () => {
  const id = await go('SLOW 4'); await session(id); await sleep(1000);
  const m = { task: id, text: '补一句', tier: 'step', requestId: 'm1' };
  assert.equal((await s.message(m)).effective, 'step');
  assert.equal((await s.message(m)).duplicate, true);
  const r = await ended(id); assert.equal(r.reason, 'done'); assert.match(r.text, /SLOW-DONE extra=\["补一句"\]/);
  assert.equal(s.store.lastRun(id).n, 1);
});

test('插话「立即」打断后同一任务接着做，不算停止', async () => {
  const id = await go('SLOW 60'); await session(id); await sleep(1000);
  assert.equal((await s.message({ task: id, text: 'ECHO 改做这个', tier: 'now', requestId: 'm2' })).effective, 'now');
  const r = await ended(id); assert.equal(r.reason, 'done', JSON.stringify(r)); assert.match(r.text, /改做这个/);
  assert.equal(s.store.lastRun(id).n, 1);
});

test('停止：整组清掉，记被停；续跑接同一会话', async () => {
  const id = await go('SLOW 60', { account: 'c-one' }), sid = await session(id), c = await child('c-one');
  const v = await s.stopTask({ task: id });
  assert.equal(v.status.code, 'stopped'); assert.ok(!alive(c)); assert.deepEqual(await s.engine.host.taskProcesses(id), []);
  assert.equal((await s.resume({ task: id, text: 'ECHO 接上了', requestId: 'm3' })).effective, 'turn');
  const r = await ended(id); assert.equal(r.reason, 'done'); assert.match(r.text, /接上了/);
  assert.equal(s.store.lastRun(id).n, 2); assert.equal(s.store.session(id), sid);
  assert.ok(e.calls('c-one').some((x) => x.resume === sid));
});

test('拒绝、部分拒绝、没额度、崩溃各记各的，失败的不留进程', async () => {
  for (const [p, reason] of [['REFUSE', 'refused'], ['REFUSE-PART', 'done'], ['QUOTA', 'quota'], ['CRASH', 'crashed']]) {
    const id = await go(p, { category: 'judge' }), r = await ended(id);
    assert.equal(r.reason, reason, `${p}：${JSON.stringify(r)}`);
    if (reason !== 'done') assert.deepEqual(await s.engine.host.taskProcesses(id), []);
  }
  const [row] = s.refusalStats({ category: 'judge' });
  assert.deepEqual([row.dispatched, row.refused, row.partial, row.rate, row.smallSample], [4, 1, 1, 50, true]);
});

test('拒绝记录按客户端、型号和类别组合筛选', () => {
  const rows = [
    ['codex', 'gpt-6.2-sol', 'ui', '甲'],
    ['codex', 'gpt-6.2-sol', 'reverse', '乙'],
    ['codex', 'gpt-fake', 'ui', '丙'],
    ['kimi', 'gpt-6.2-sol', 'ui', '丁'],
  ];
  const at = Date.now();
  for (const [client, model, category, reason] of rows) {
    s.addRefusal({ client, model, category, reason, at, tags: [reason] });
  }
  const client = 'codex', model = 'gpt-6.2-sol';
  for (const [query, expected] of [
    [{ client }, ['丙', '乙', '甲']],
    [{ model }, ['丁', '乙', '甲']],
    [{ client, model }, ['乙', '甲']],
    [{ client, model, category: '前端' }, ['甲']],
  ]) {
    const result = s.refusals(query);
    assert.equal(result.length, expected.length);
    assert.deepEqual(result.map(r => [r.client, r.model, r.category, r.reason, r.tags]),
      expected.map(reason => [...rows.find(row => row[3] === reason), [reason]]));
  }
});

test('拒绝后换人做成，记下是谁做成的；误判可作废', async () => {
  const a = await go('REFUSE', { category: 'retry' }); await ended(a);
  const b = await go('ECHO 我来', { category: 'retry', client: 'codex', model: 'gpt-fake', effort: 'medium', retryOf: a }); await ended(b);
  const [r] = s.refusals({ category: 'retry' }); assert.equal(r.done_by, 'codex/gpt-fake');
  assert.deepEqual(s.updateRefusal({ id: r.id, tags: ['脱壳'], promptAdded: false }).tags, ['脱壳']);
  s.updateRefusal({ id: r.id, voidReason: '误判' });
  assert.equal(s.refusalStats({ category: 'retry', client: 'claude' })[0].refused, 0);
});

test('要授权：转收件箱，可标给用户，批了接着做', async () => {
  const id = await go('ASK'), p = await until(() => s.store.pendingPermissions(id)[0], 20_000, '授权请求');
  assert.equal(s.result({ task: id }).status.label, '需要授权');
  const item = s.inbox({ parent: 'main-1' }).find((i) => i.task === id && i.kind === 'permission'); assert.ok(item);
  s.escalate({ id: item.id }); assert.ok(s.inbox({ forUser: true }).some((i) => i.id === item.id));
  await s.permit({ id: p.id, decision: 'allow', response: { updatedInput: { answers: { '用哪个方案？': '甲' } } } });
  assert.equal((await ended(id)).reason, 'done');
});

test('没反应只提醒一次，不杀', async () => {
  const id = await go('HANG'), real = s.settings.quietMinutes;
  await session(id); s.settings.quietMinutes = 0.01;
  try {
    await until(() => s.inbox().some((i) => i.task === id && i.kind === 'quiet') && s.result({ task: id }).status.quiet, 20_000, '提醒');
    const { status } = s.result({ task: id }); assert.equal(status.code, 'running'); assert.equal(status.quiet, true);
    await sleep(900); assert.equal(s.inbox({ all: true }).filter((i) => i.task === id && i.kind === 'quiet').length, 1);
  } finally { s.settings.quietMinutes = real; }
  await s.stopTask({ task: id });
});

test('改同一批文件的后来者排队，前一个结束自动开跑；没冲突的不等', async () => {
  const dir = path.join(e.work, 'src'), a = await go('SLOW 3', { paths: [dir] });
  const b = await s.dispatch(job('ECHO 排到了', { paths: [path.join(dir, 'a.js')] }));
  assert.equal(b.status.code, 'queued'); assert.ok(b.status.waitingFor);
  const c = await go('ECHO 不相干', { paths: [path.join(e.work, 'src2')] });
  assert.equal((await ended(c)).reason, 'done'); assert.ok(s.store.openRun(a));
  await ended(a); assert.match((await ended(b.id)).text, /排到了/);
});

test('转归属：未读消息跟着走，别人的不能签收', async () => {
  const id = await go('ECHO 归属', { parent: 'old-main' }); await ended(id);
  assert.deepEqual(s.transfer({ from: 'old-main', to: 'new-main' }), { moved: 1, unread: 1 });
  assert.equal(s.inbox({ parent: 'old-main' }).length, 0);
  const [i] = s.inbox({ parent: 'new-main' }); assert.equal(i.task, id);
  assert.equal(s.ack({ ids: [i.id], parent: 'old-main' }).acked, 0);
  assert.equal(s.ack({ ids: [i.id], parent: 'new-main' }).acked, 1);
});

test('接管：先停后台、核实已停、给命令；接管期间不能续跑', async () => {
  const id = await go('SLOW 60'), sid = await session(id); await sleep(500);
  const t = await s.takeover({ task: id });
  assert.deepEqual(await s.engine.host.taskProcesses(id), []);
  assert.equal(t.sessionId, sid); assert.match(t.line, /^c-(one|two) --resume /);
  await assert.rejects(s.resume({ task: id, text: 'ECHO x', requestId: 'm4' }), { code: 'TAKEN' });
  await s.releaseTakeover({ task: id });
  await s.resume({ task: id, text: 'ECHO 回来了', requestId: 'm5' });
  assert.match((await ended(id)).text, /回来了/);
});

test('强杀后台：AI 全清，任务记崩溃，重开后能续，不自动重跑', async () => {
  const id = await go('SLOW 60', { account: 'c-two' }), sid = await session(id), c = await child('c-two'), old = s.engine;
  const procs = [...(await old.host.taskProcesses(id)).map((p) => p.pid), c];
  process.kill(old.host.started.child.pid);
  assert.equal((await ended(id)).reason, 'crashed'); assert.deepEqual(procs.filter(alive), [], '记账时旧进程必须已经全死');
  await until(() => s.engine !== old && s.engine.up, 40_000, '后台重开');
  await sleep(1500); assert.equal(s.store.lastRun(id).n, 1);
  await s.resume({ task: id, text: 'ECHO 续上', requestId: 'm6' });
  assert.match((await ended(id)).text, /续上/); assert.equal(s.store.session(id), sid);
});

test('其余几家走通派活；插话返回实际生效的档；额度文字认得出', async () => {
  for (const [client, model, effort, tier, eff] of [['codex', 'gpt-fake', 'medium', 'step', 'step'], ['kimi', 'k3', 'none', 'now', 'restart'], ['agy', 'gemini-fake', 'high', 'step', 'restart']]) {
    const id = await go('SLOW 5', { client, model, effort }); await session(id); await sleep(1000);
    assert.equal((await s.message({ task: id, text: '补充', tier, requestId: 'mx' + client })).effective, eff, client);
    const r = await ended(id); assert.equal(r.reason, 'done', client + JSON.stringify(r));
    assert.equal((await ended(await go('QUOTA', { client, model, effort }))).reason, 'quota', client);
  }
});

test('子进程里没有窗口和会话变量，工作目录是真实目录', () => {
  for (const c of e.calls('c-one').filter((x) => x.call === 'start')) {
    assert.equal(c.cwd.toLowerCase(), e.work.toLowerCase());
    assert.deepEqual(c.env.filter((k) => /^(HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|DISPATCH_|AI_POOL_|PASEO_|AGENT_SCHED|CLAUDE_CODE_SESSION|CLAUDECODE)/.test(k)), []);
  }
});

test('连续两次没启动起来：自动暂停这个账号，验收后可恢复', async () => {
  const x = e.registry.accounts.find((a) => a.id === 'x-one'), pick = { client: 'codex', model: 'gpt-fake', effort: 'medium' };
  const real = s.engine.create; s.engine.create = async () => { throw new Error('不认识的协议版本'); };
  try { for (let i = 0; i < 2; i++) assert.equal((await ended(await go('ECHO x', pick))).reason, 'crashed'); } finally { s.engine.create = real; }
  await assert.rejects(s.dispatch(job('ECHO x', pick)), { code: 'UNAVAILABLE' });
  s.unpause({ account: x.id }); assert.equal((await ended(await go('ECHO x', pick))).reason, 'done');
});

test('派活停用一个号：只是不派，不卸载、不重开后台；切回来马上能派', async () => {
  const x = e.registry.accounts.find((a) => a.id === 'k-one'), old = s.engine; x.dispatch = 'off'; e.saveRegistry();
  await assert.rejects(s.dispatch(job('ECHO x', { client: 'kimi', model: 'k3' })), { code: 'NAMED' });
  await sleep(1500); assert.equal(s.engine, old); assert.ok(s.health().accounts.includes('k-one'));
  x.dispatch = 'auto'; e.saveRegistry();
  assert.equal((await ended(await go('ECHO 切回来', { client: 'kimi', model: 'k3' }))).reason, 'done');
});

test('进程被单独强杀：不留残余，记崩溃', async () => {
  const id = await go('SLOW 60', { account: 'c-one' }); await session(id); await sleep(500);
  const procs = await s.engine.host.taskProcesses(id); const w = s.detail({ task: id }).processes.find((p) => p.role === 'main');
  process.kill(w.pid); assert.equal((await ended(id)).reason, 'crashed'); await until(() => !procs.some((p) => alive(p.pid)), 5000, '残余清掉');
});

test('排队的任务可以改派别的 AI，开跑后不行；把关同派活', async () => {
  const dir = path.join(e.work, 'reassign'), a = await go('SLOW 3', { paths: [dir] });
  const b = await s.dispatch(job('ECHO 改派后', { paths: [dir] })); assert.equal(b.status.code, 'queued');
  await assert.rejects(() => s.reassign({ task: b.id, client: 'codex', model: 'gpt-fake', effort: 'medium', chosenBy: 'main', reason: '换人', by: 'someone-else' }), /归「/);
  await assert.rejects(() => s.reassign({ task: b.id, client: 'codex', model: 'gpt-fake', chosenBy: 'main', reason: '换人', by: 'main-1' }), /档位/);
  const r = await s.reassign({ task: b.id.slice(0, 8), client: 'codex', model: 'gpt-fake', effort: 'medium', chosenBy: 'main', reason: '换人', by: 'main-1' });
  assert.equal(r.account, 'x-one'); assert.equal(r.status.code, 'queued');
  assert.ok(s.store.lastEvent(b.id, 'reassigned'));
  await assert.rejects(() => s.reassign({ task: a, client: 'codex', model: 'gpt-fake', effort: 'medium', chosenBy: 'main', reason: '换人', by: 'main-1' }), /已经开跑/);
  await ended(a); const done = await ended(b.id); assert.equal(done.reason, 'done'); assert.equal(s.store.task(b.id).client, 'codex');
});

test('合并：排队的并进排队的就并正文，并进在跑的就发补充说明；被并的显示已合并', async () => {
  const dir = path.join(e.work, 'merge'), a = await go('SLOW 4', { paths: [dir] });
  const b = await s.dispatch(job('ECHO 乙', { paths: [dir] })), c = await s.dispatch(job('ECHO 丙', { paths: [path.join(e.work, 'merge2')], devices: ['ld9'] }));
  const d = await s.dispatch(job('ECHO 丁', { paths: [dir] }));
  await assert.rejects(() => s.merge({ from: d.id, into: b.id, by: 'someone-else' }), /归「/);
  await assert.rejects(() => s.merge({ from: a, into: b.id, by: 'main-1' }), /只有排队中/);
  const r = await s.merge({ from: d.id, into: b.id, note: '同一个菜单', by: 'main-1' });
  assert.match(r.how, /正文/); assert.equal(r.from.status.code, 'merged');
  const bt = s.store.task(b.id); assert.match(bt.prompt, /合并进来的任务「任务\d+」】（同一个菜单）[\s\S]*ECHO 丁/);
  await until(() => s.store.openRun(a), 10_000, '甲在跑');
  const r2 = await s.merge({ from: b.id, into: a, by: 'main-1' }).catch((err) => err);
  if (!(r2 instanceof Error)) { assert.match(r2.how, /补充说明/); assert.equal(s.detail({ task: b.id }).status.code, 'merged'); }
  await ended(a); if (c.status.code !== 'merged') await ended(c.id);
});

test('续跑时客户端秒退一个字没回：自动再续一次，再退就不试了', async () => {
  const id = await go('ECHO 第一轮'); await ended(id);
  const mark = path.join(e.work, 'crash-once-' + Date.now());
  await s.resume({ task: id, text: 'CRASHONCE ' + mark, requestId: 'cr1', by: 'main-1' });
  await until(() => s.store.get('SELECT 1 FROM runs WHERE task=? AND n=3', id), 30_000, '自动再续').catch((err) => { console.log('RUNS', JSON.stringify(s.store.all('SELECT n,end_reason,detail FROM runs WHERE task=?', id))); throw err; });
  const r = await ended(id); assert.equal(r.reason, 'done'); assert.match(r.text, /续上了/);
  assert.match(s.store.get('SELECT detail FROM runs WHERE task=? AND n=2', id).detail, /自动再续/);
});

test('Codex 两轮未执行：原生完成事件落为出错，收件和通知一致，不自动续跑', async () => {
  const pick = { client: 'codex', model: 'gpt-fake', effort: 'medium', parent: 'codex-no-execution', paths: [e.work] };
  const task = await go('UNEXECUTED-LEGACY', pick);
  const first = await ended(task);
  assert.equal(first.reason, 'failed');
  assert.match(first.detail, /未执行任何工具调用/);
  assert.equal(first.status.code, 'failed');
  const sid = await session(task);
  await s.resume({ task, text: 'UNEXECUTED-RESUME', requestId: 'unexecuted-resume' });
  const second = await ended(task);
  assert.equal(second.reason, 'failed');
  assert.match(second.detail, /未执行任何工具调用/);
  assert.match(second.text, /没有实际命令执行/);
  assert.equal(s.store.session(task), sid);
  assert.equal(s.store.lastRun(task).n, 2);
  assert.equal(s.store.lastRun(task).retry_at, null);
  assert.equal(s.inbox({ parent: pick.parent }).filter(i => i.task === task && i.kind === 'failed' && i.summary.includes('未执行')).length, 2);
  assert.equal(s.inbox({ parent: pick.parent }).filter(i => i.task === task && i.kind === 'done').length, 0);
  await until(() => notes.sent.some(x => x.sessionId === pick.parent && x.text.includes('未执行')));
  assert.equal(s.result({ task, ack: pick.parent }).reason, 'failed');
  assert.equal(s.inbox({ parent: pick.parent }).filter(i => i.task === task).length, 0);
  assert.equal(e.calls('x-one').filter(x => x.method === 'turn/start' && x.params.includes('UNEXECUTED-') && x.params.includes('需要在本机读取')).length, 2);
  assert.equal((await ended(await go('纯文字问答', { ...pick, paths: [] }))).reason, 'done');
});
