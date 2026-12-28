// 自动压缩在用量多少时发生。读账号自己的设置，读不到、或这家没有这项设置返回 null。
import { agentOf } from '../../src/agents/index.mjs';
import { nativeSessionSettings } from '../skills/handoff/scripts/session-settings.mjs';

export function compactLine({ client, home, sessionId, file }) {
  try { return agentOf(client).window?.compactLine?.(home, () => nativeSessionSettings(client, sessionId, { file }).model) ?? null; }
  catch { return null; }
}
