import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { paneIdentity, sameTerminal, sameWindow } from './window-identity.mjs';
import { probeWindow } from '../hooks/dispatch-reports.mjs';

const before = { pane_id: 'w4:pD2', tab_id: 'w4:t98', workspace_id: 'w4', terminal_id: 'term_old', agent: 'claude',
  agent_session: { agent: 'claude', source: 'herdr:claude', kind: 'id', value: '0102f050-ab39-4124-a506-04af20304522' } };
const after = { ...before, terminal_id: 'term_new' };
const herdrWith = pane => (g, a) => g === 'pane' && a === 'get' ? { result: { pane } } : null;

test('Herdr restart: same pane and native session stays the same window with a new terminal', () => {
  const old = paneIdentity(before), now = paneIdentity(after);
  assert.equal(sameWindow(old, now), true);
  assert.equal(sameTerminal(old, now), false);
  assert.equal(probeWindow(old, herdrWith(after)), 'live');
});
test('a different session or a sessionless new terminal in the same pane is not the same window', () => {
  const old = paneIdentity(before);
  const other = { ...after, agent_session: { ...before.agent_session, value: '66666666-2222-3333-4444-555555555555' } };
  assert.equal(sameWindow(old, paneIdentity(other)), false);
  assert.equal(probeWindow(old, herdrWith(other)), 'gone');
  const bare = { ...after, agent: undefined, agent_session: undefined };
  assert.equal(probeWindow(old, herdrWith(bare)), 'gone');
});
