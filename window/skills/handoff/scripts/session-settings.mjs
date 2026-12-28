import fs from 'node:fs';
import path from 'node:path';
import { agentOf } from '../../../../src/agents/index.mjs';
import { agyCacheDir, client, sessionOwner } from '../../../bin/agents-registry.mjs';

// Read the latest complete native record, even if a large tool result follows it.
function* recentRecords(file) {
  const fd = fs.openSync(file, 'r');
  try {
    let pos = fs.fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      const len = Math.min(pos, 64 * 1024);
      pos -= len;
      const chunk = Buffer.alloc(len);
      fs.readSync(fd, chunk, 0, len, pos);
      const block = Buffer.concat([chunk, carry]);
      let end = block.length;
      for (let i = block.length - 1; i >= 0; i--) {
        if (block[i] !== 10) continue;
        try { yield JSON.parse(block.subarray(i + 1, end).toString('utf8')); } catch {}
        end = i;
      }
      carry = block.subarray(0, end);
    }
    try { yield JSON.parse(carry.toString('utf8')); } catch {}
  } finally { fs.closeSync(fd); }
}

export function nativeSessionSettings(kind, id, { file, cache, now = Date.now() } = {}) {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id || '')) return {};
  try {
    if (agentOf(kind).window?.settingsInCache) {
      const o = JSON.parse(fs.readFileSync(path.join(cache ?? agyCacheDir(), `ctx-${id}.json`), 'utf8'));
      if (o.version !== 1 || o.known !== true || o.conversationId !== id || !Number.isFinite(o.ts) || now - o.ts > 120000 || o.ts > now + 5000) return {};
      return { model: o.model || null, effort: o.effort || null, ctx: o.used ?? null };
    }
    file ??= sessionOwner(kind, id)?.file;
    if (!file) return {};
    return agentOf(kind).window?.settings?.(recentRecords(file), file) ?? { ctx: null };
  } catch { return {}; }
}

export function handoffSettings(source, target, actual, { model, effort, fallbackEffort } = {}) {
  const same = source === target;
  const selectedModel = model || (same ? actual.model : null) || null;
  // An explicit variant can already encode its effort in the model name.
  const variant = agentOf(target).window?.effortIn?.(model);
  let selectedEffort = effort || variant || actual.effort || fallbackEffort || null;
  const capabilities = client(target)?.capabilities;
  if (!same && capabilities?.effortFlag && selectedEffort) {
    const levels = capabilities.efforts;
    if (!levels.includes(selectedEffort)) {
      const order = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
      const index = order.indexOf(selectedEffort);
      selectedEffort = index < 0 ? fallbackEffort || null : levels.reduce((best, level) =>
        Math.abs(order.indexOf(level) - index) < Math.abs(order.indexOf(best) - index) ? level : best, levels[0]);
    }
  }
  return { model: selectedModel, effort: selectedEffort };
}
