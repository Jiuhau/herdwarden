import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { startInShell } from './shell-start.mjs';

function shell(overrides = {}) {
  let clock = 0, starts = 0;
  const run = () => startInShell({
    paneId: 'w1:p3', guard: () => ({}), now: () => clock, wait: async ms => { clock += ms; },
    screen: () => 'PS X:/work>', processes: () => ({ pane_id: 'w1:p3', shell_pid: 7, foreground_processes: [{ pid: 7 }] }),
    ...overrides, start: async () => { starts++; return overrides.start?.(); },
  });
  return { run, starts: () => starts, now: () => clock };
}

test('pending launch, occupied foreground or a newly reported session prevents the first write', async () => {
  let checks = 0;
  for (const options of [
    { guard: () => ({ occupied: '已有启动请求待确认' }) },
    { guard: () => ({ occupied: ++checks === 2 && '已出现客户端或会话' }) },
    { processes: () => ({ pane_id: 'w1:p3', shell_pid: 7, foreground_processes: [{ pid: 9, name: 'tool.exe' }] }) },
  ]) {
    const f = shell(options);
    await assert.rejects(f.run(), /待确认|已出现|已占用/);
    assert.equal(f.starts(), 0);
  }
});

test('a stable banner, draft, or missing process evidence never authorizes a write', async () => {
  for (const options of [{ screen: () => 'PowerShell 7' },
    { screen: () => 'PS X:/work> secret $' }, { processes: () => null }]) {
    const f = shell(options);
    await assert.rejects(f.run(), e => e.keepPane && /w1:p3.*180000ms.*未发/.test(e.message) && !e.message.includes('secret'));
    assert.equal(f.starts(), 0);
  }
});

test('no replay after a refusal, timeout or lost ownership, even with a prompt still visible', async () => {
  for (const code of ['agent_pane_busy', 'pane_not_ready', 'agent_name_not_found', 'no longer owns', 'ETIMEDOUT']) {
    const f = shell({ start: async () => { throw Error(code); } });
    await assert.rejects(f.run(), e => e.keepPane && e.cause.message === code && /已发，不重发/.test(e.message));
    assert.equal(f.starts(), 1);
    assert.equal(f.now(), 0);
  }
});
