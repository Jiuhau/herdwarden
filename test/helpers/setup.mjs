import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway } from '../../src/gateway.mjs';
import { fakeHerdr } from './fake-herdr.mjs';

export const address = (name) => path.join(os.tmpdir(), `herdwarden-test-${randomUUID()}`, name);

export async function waitFor(check, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(10)) if (check()) return;
  assert.fail('等不到预期状态');
}

export async function setup(t, { reply, decide, upstream = true } = {}) {
  const real = address('herdr.sock'), gate = address('gateway.sock'), logs = [];
  const herdr = upstream ? await fakeHerdr(real, { reply }) : null;
  const gateway = createGateway({ listen: gate, upstream: real, decide, log: (e) => logs.push(e) });
  await gateway.start();
  t.after(async () => { await gateway.stop(); await herdr?.stop(); });
  return { real, gate, logs, herdr, gateway };
}
