// 给中控台和命令行用的本机接口：只听 127.0.0.1，必须带令牌。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Rejected } from './accounts.mjs';

// 对外的操作名 → 核心方法。不在这里的一律 404。
export const OPS = { cron: 'cron', wakeup: 'wakeup', relay: 'quotaRelay', 'relay-snapshot': 'relaySnapshot', health: 'health', options: 'options', 'board-advice': 'boardAdvice', dispatch: 'dispatch', list: 'list', show: 'detail', result: 'result', process: 'process', say: 'message', stop: 'stopTask', collect: 'collectResult', reassign: 'reassign', merge: 'merge', resume: 'resume', permit: 'permit',
  inbox: 'inbox', ack: 'ack', escalate: 'escalate', transfer: 'transfer', takeover: 'takeover', 'takeover-release': 'releaseTakeover',
  'refusal-stats': 'refusalStats', refusals: 'refusals', 'refusal-add': 'addRefusal', 'refusal-update': 'updateRefusal', pause: 'pause', unpause: 'unpause', 'auto-restart': 'autoRestart', 'dismiss-alert': 'dismissAlert', context: 'context', 'context-line': 'contextLine', export: 'export', whose: 'whose', 'refusal-import': 'importRefusals', 'old-tasks-import': 'importOldTasks',
  'outcome-stats': 'outcomeStats', outcomes: 'outcomes', 'outcome-set': 'setOutcome', 'outcome-import': 'importOutcomes' };

export function ensureToken(file) {
  try { const t = fs.readFileSync(file, 'utf8').trim(); if (t.length >= 40) return t; } catch {}
  const t = randomBytes(32).toString('base64url');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}

export function startApi(scheduler, { port, token, log = () => {}, onShutdown }) {
  const want = Buffer.from('Bearer ' + token);
  const allowed = (req) => { const got = Buffer.from(req.headers.authorization ?? ''); return got.length === want.length && timingSafeEqual(got, want); };
  const streams = new Set();
  scheduler.store.onEvent = (e) => { for (const r of streams) r.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`); };
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    const fail = (status, code, message, extra = {}) => send(status, { ok: false, error: { code, message, ...extra } });
    try {
      // 防网页借浏览器打进来：主机名要对，带来源的一律不收
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '') || req.headers.origin) return fail(403, 'ORIGIN', '只接受本机程序调用');
      if (!allowed(req)) return fail(401, 'TOKEN', '令牌不对');
      const url = new URL(req.url, 'http://127.0.0.1'), op = url.pathname.replace(/^\/v1\//, '');
      if (req.method === 'GET' && op === 'events') {
        const after = Number(url.searchParams.get('after') ?? req.headers['last-event-id'] ?? NaN);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
        res.write(': ok\n\n');
        if (Number.isFinite(after)) for (const e of scheduler.store.all('SELECT seq,task,kind FROM events WHERE seq>? ORDER BY seq LIMIT 5000', after)) res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
        streams.add(res); req.on('close', () => streams.delete(res)); return;
      }
      if (req.method !== 'POST') return fail(405, 'METHOD', '用 POST');
      let body = '';
      for await (const c of req) { body += c; if (body.length > 4e6) return fail(413, 'SIZE', '内容太大'); }
      let args; try { args = body ? JSON.parse(body) : {}; } catch { return fail(400, 'JSON', '不是合法的 JSON'); }
      if (op === 'restart-plan' || op === 'restart') {
        const plan = await scheduler.restartPlan(args);
        if (op === 'restart-plan') return send(200, { ok: true, result: plan });
        if (plan.action !== 'restart' || scheduler.engine.generation !== args.generation)
          throw new Rejected('INCOMPATIBLE', '底座或启动配置已变化，未重启');
        await onShutdown({ detach: true });
        return send(200, { ok: true, result: { restarting: true } });
      }
      if (op === 'shutdown') {
        await onShutdown({ force: args.force === true });
        return send(200, { ok: true, result: { stopped: true } });
      }
      if (scheduler.closing) throw new Rejected('DOWN', '调度正在交接');
      if (!Object.hasOwn(OPS, op)) return fail(404, 'OP', '没有这个操作：' + op);
      send(200, { ok: true, result: (await scheduler[OPS[op]](args)) ?? null });
    } catch (e) {
      if (e instanceof Rejected) return fail(409, e.code, e.message, e.options ? { options: e.options } : {});
      log(`接口出错 ${req.url}：${e.message}`);
      if (!res.headersSent) fail(500, 'INTERNAL', e.message);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.on('error', (e) => log('接口出错：' + e.message));
    server.listen(port, '127.0.0.1', () => resolve({ port, close: () => new Promise((r) => { for (const s of streams) s.end(); server.close(() => r()); server.closeIdleConnections(); }) }));
  });
}
