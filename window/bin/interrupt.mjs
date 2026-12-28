// 让一个窗口停下正在干的活。只按客户端自己写明能停的键，写到一半认不准就不按。
import { setTimeout as delay } from 'node:timers/promises';
import { agentOf, unsupported } from '../../src/agents/index.mjs';
import { interruptBoundKimi } from '../skills/handoff/scripts/kimi-tui.mjs';
import { idleEditor, offersInterrupt } from './dispatch-readiness.mjs';

/** window 是目标窗口，io 是它的读写通道：readAgent、readScreen、sendKeys。返回 { ready, interrupted?, reason? }。 */
export async function interrupt(window, io) {
  const initial = io.readAgent();
  if (!initial) return { ready:false,reason:'identity-changed' };
  if (idleEditor(initial)) return { ready:true, interrupted:false };
  if (initial.agent_status !== 'working') return { ready:false,reason:'client-blocked-or-not-ready' };
  const own = agentOf(window.client).window;
  if (own?.tui) return interruptBoundKimi(io);
  if (!own?.interruptHint) return { ready:false,reason:unsupported(window.client, '按停') };
  if (!offersInterrupt(window.client,io.readScreen()) || io.readAgent()?.agent_status !== 'working' || !offersInterrupt(window.client,io.readScreen()))
    return { ready:false,reason:'client-does-not-advertise-verified-interrupt' };
  io.sendKeys(window.paneId,'esc');
  for (let i = 0; i < 24; i++) {
    await delay(350);
    const a = io.readAgent();
    if (!a) return { ready:false,reason:'identity-changed' };
    if (idleEditor(a)) return { ready:true,interrupted:true };
  }
  return { ready:false,reason:'interrupt-unconfirmed' };
}
