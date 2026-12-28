// 往窗口里投话只有一个出口（window/core/program-text.mjs），授权核对靠它的登记认出哪些话不是用户说的。扫全仓，绕开的直接失败。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), OUTLET = 'window/core/program-text.mjs';
// 直接投话的写法：薄命令的 agent prompt、pane send-text、pane run，接口名，和 Codex 的 turn/start、turn/steer
const DIRECT = [/['"`]agent['"`]\s*,\s*['"`]prompt['"`]/g, /['"`]pane['"`]\s*,\s*['"`](?:send-text|send-input|run)['"`]/g,
  /['"`](?:agent\.prompt|agent\.send_input|pane\.send_text|pane\.send_input)['"`]/g, /['"`]turn\/(?:start|steer)['"`]/g];
// 不投话，只是列出方法名做归类和拦截
const NAMES_ONLY = ['src/methods.mjs'];
const bypass = source => DIRECT.flatMap(pattern => [...source.matchAll(pattern)])
  .filter(hit => !source.slice(hit.index, hit.index + 400).split('\n')[0].includes('programInput(')).map(hit => hit[0]);

test('扫全仓：往窗口投话的地方都走统一出口', () => {
  const found = [], seen = [];
  for (const part of ['src', 'window', 'scheduler', 'quota', 'launcher', 'bin', 'console-plugin']) {
    for (const name of fs.readdirSync(path.join(ROOT, part), { recursive: true })) {
      const file = (part + '/' + name).replaceAll('\\', '/');
      if (!/\.(?:mjs|cjs|js)$/.test(file) || /\.test\.mjs$|\/node_modules\/|\/test\//.test(file) || file === OUTLET || NAMES_ONLY.includes(file)) continue;
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      if (/promptPane\(|programInput\(/.test(source)) seen.push(file);
      found.push(...bypass(source).map(hit => file + '：' + hit));
    }
  }
  assert.deepEqual(found, [], '这些地方没走 promptPane，授权核对会把投的话当成用户说的');
  assert.ok(seen.length >= 8, '扫到的投话文件太少，是不是没扫全：' + seen.join('、'));
});

test('扫描认得出各种写法', () => {
  for (const line of ["herdr('agent','prompt',p,x)", 'herdr("agent", "prompt", p, x)', "const a = ['agent',\n  'prompt']", "herdr('pane', 'send-text', p, x)",
    "call('pane.send_input', x)", "rpc.request('turn/start', { input: [{ text }] })"]) assert.equal(bypass(line).length, 1, line);
  for (const line of ["promptPane(herdr, p, x)", "rpc.request('turn/start', { input: [{ text: programInput(text) }] })", "args[0] === 'agent' && args[1] === 'prompt'"]) assert.deepEqual(bypass(line), [], line);
});
