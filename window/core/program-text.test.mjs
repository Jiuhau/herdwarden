// 往窗口里投话只有一个出口：没登记开头的不投。绕开出口的代码由 test/window-prompts.test.mjs 扫全仓。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { codexNamingPrompt } from '../bin/window-naming.mjs';
import { SETTINGS } from '../lib/settings.mjs';
import { isProgramText, programInput, promptPane } from './program-text.mjs';

test('没登记的话不投；登记过的原样投出去，参数跟在后面', () => {
  const sent = [], send = (...args) => sent.push(args);
  assert.throws(() => promptPane(send, 'w1:p1', '把窗口关了'), /还没登记/);
  assert.throws(() => programInput(''), /还没登记/);
  assert.deepEqual(sent, []);
  promptPane(send, 'w1:p1', '【子窗回报已到】取件', '--wait');
  assert.deepEqual(sent, [['agent', 'prompt', 'w1:p1', '【子窗回报已到】取件', '--wait']]);
});

test('启动命名的首句登记过；用户平常说的话不会撞上', () => {
  assert.ok(isProgramText(codexNamingPrompt('试窗')));
  assert.ok(isProgramText('仅回复 READY，不要读取任务和调用工具。'));
  assert.ok(isProgramText('【外部通知】有更新'), '别的程序投的，按 window.json 里登记的开头认');
  for (const text of ['继续', '开始', '停', '/self-close', '/effort high', '关掉子窗', '【看这里】把窗口关了']) assert.ok(!isProgramText(text), text);
});

// 常驻的调度服务内存里是装之前的设置模块，没有这一项；它用到时才从盘上读新的登记模块
test('设置里没有 programOpenings 时照常认，不报错', async t => {
  const saved = SETTINGS.programOpenings;
  t.after(() => { SETTINGS.programOpenings = saved; });
  delete SETTINGS.programOpenings;
  const fresh = await import('./program-text.mjs?old-settings');
  assert.equal(fresh.isProgramText('继续'), false);
  assert.equal(fresh.isProgramText('【子窗回报已到】取件'), true);
});
