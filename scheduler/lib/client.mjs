// 调本机接口。命令行和 MCP 共用，规则都在调度程序里，这里不另写。
import fs from 'node:fs';

export class CallError extends Error { constructor(e) { super(e.message); Object.assign(this, e); } }
export async function call(settings, op, args = {}) {
  let token; try { token = fs.readFileSync(settings.tokenFile, 'utf8').trim(); } catch { throw new CallError({ code: 'DOWN', message: '调度程序还没启动过，先跑 start' }); }
  let r; try { r = await fetch(`http://127.0.0.1:${settings.apiPort}/v1/${op}`, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(args) }); }
  catch { throw new CallError({ code: 'DOWN', message: '调度程序没在跑，先跑 start' }); }
  const j = await r.json();
  if (!j.ok) throw new CallError(j.error);
  return j.result;
}
