// Herdr 网关：监听自己的命名管道，按方法分流，转发给真正的 Herdr。
//
// Herdr 0.9.5 的通信方式（对真实服务只读实测）：每条连接只处理第一行请求，回一行就关；
// events.subscribe 先回一行 subscription_started，之后一直推事件，客户端再写什么都不理。
// 所以网关每条连接也只认第一行，后面多出来的不转发，免得夹带没判断过的写操作。
import net from 'node:net';
import path from 'node:path';
import { classify } from './methods.mjs';
import { decide as defaultDecide } from './policy.mjs';

const NEWLINE = 0x0a;
const MAX_REQUEST = 16 * 1024 * 1024;
/** 网关自己回答的探测，用来分清对面是网关还是占了网关地址的别的 Herdr 服务。 */
export const HELLO = 'manager.ping';
const TARGET_KEYS = ['pane_id', 'tab_id', 'workspace_id', 'target', 'target_pane_id'];

/** Herdr 的地址写成文件路径，Windows 上实际是同名的命名管道。 */
export function pipeName(address) {
  if (process.platform !== 'win32' || address.startsWith('\\\\.\\pipe\\')) return address;
  return '\\\\.\\pipe\\' + path.win32.resolve(address);
}

const errorLine = (id, code, message) => JSON.stringify({ id, error: { code, message } }) + '\n';

// 只取编号，不取正文。
function targetOf(params) {
  const out = {};
  for (const key of TARGET_KEYS) if (typeof params?.[key] === 'string') out[key] = params[key].slice(0, 64);
  return out;
}

/** 确认这个地址上是网关。是就返回 null，不是就返回原因。 */
export function checkGateway(address, timeout = 3000) {
  return new Promise((resolve) => {
    let text = '';
    const s = net.connect(pipeName(address), () => s.write(`{"id":"hello","method":"${HELLO}","params":{}}\n`));
    s.setTimeout(timeout, () => { resolve('no_answer'); s.destroy(); });
    s.on('data', (d) => { text += d; });
    s.on('error', (e) => resolve(e.code));
    s.on('close', () => resolve(text.includes('"manager_pong"') ? null : 'not_gateway'));
  });
}

export function createGateway({ listen, upstream, decide = defaultDecide, log = () => {} }) {
  const listenPipe = pipeName(listen), upstreamPipe = pipeName(upstream);
  if (listenPipe.toLowerCase() === upstreamPipe.toLowerCase()) throw new Error('网关地址和 Herdr 地址不能相同');
  const sockets = new Set();
  let counter = 0, stopping = false, active = 0;

  const server = net.createServer((client) => {
    if (stopping) { client.on('error', () => {}).destroy(); return; } // 停的过程中刚好连进来的，不留它拖住停止
    const conn = ++counter;
    sockets.add(client);
    active++;
    client.on('close', () => { active--; sockets.delete(client); });
    client.on('error', () => {}); // 对方断开时 close 会跟着来
    let received = [], size = 0;
    const onData = (chunk) => {
      const at = chunk.indexOf(NEWLINE);
      if (at < 0) {
        received.push(chunk); size += chunk.length;
        if (size > MAX_REQUEST) {
          client.off('data', onData); client.off('close', onEarlyClose);
          log({ conn, event: 'rejected', code: 'gateway_request_too_large' });
          client.end(errorLine('', 'gateway_request_too_large', '请求超过 16 MB，网关没有转发。'));
        }
        return;
      }
      client.off('data', onData); client.off('close', onEarlyClose);
      client.on('data', () => {}); // 继续读才能发现断开；多余内容丢弃
      const line = Buffer.concat([...received, chunk.subarray(0, at + 1)]);
      received = [];
      if (chunk.length > at + 1) log({ conn, event: 'extra_input_dropped', bytes: chunk.length - at - 1 });
      handle(client, line, conn).catch((e) => {
        log({ conn, event: 'internal_error', error: e.code ?? e.name });
        client.end(errorLine('', 'gateway_internal_error', '网关内部出错，请求没有确认送达，也不会重发。'));
      });
    };
    const onEarlyClose = () => { if (size) log({ conn, event: 'client_closed_before_request', bytes: size }); };
    client.on('data', onData);
    client.on('close', onEarlyClose);
  });

  async function handle(client, line, conn) {
    let request;
    try { request = JSON.parse(line.toString('utf8')); } catch { request = null; }
    const id = typeof request?.id === 'string' ? request.id : '';
    if (typeof request?.method !== 'string') {
      log({ conn, event: 'rejected', code: 'gateway_invalid_request' });
      client.end(errorLine(id, 'gateway_invalid_request', '请求不是合法的 Herdr 请求（要一行 JSON，且有 method），网关没有转发。'));
      return;
    }
    const { method, params } = request;
    if (method === HELLO) { client.end(JSON.stringify({ id, result: { type: 'manager_pong' } }) + '\n'); return; }
    const { category, guarded } = classify(method);
    const entry = { conn, method: method.slice(0, 80), category, target: targetOf(params) };

    if (guarded) {
      let verdict;
      try { verdict = await decide({ method, category, params }); }
      catch (e) { verdict = { action: 'deny', reason: `管家判断出错（${e.name}），按拒绝处理`, entry: '稍后再试或告诉用户。' }; }
      if (verdict?.action !== 'forward') {
        log({ ...entry, event: 'denied' });
        client.end(errorLine(id, 'gateway_denied',
          `${verdict?.reason ?? '管家没有给出放行结论'}。${verdict?.entry ?? ''}（${method} 没有执行）`));
        return;
      }
      if (client.destroyed) { log({ ...entry, event: 'client_closed_before_forward' }); return; }
    }
    forward(client, line, { id, method, guarded, entry });
  }

  function forward(client, line, { id, method, guarded, entry }) {
    const started = Date.now();
    const up = net.connect(upstreamPipe);
    sockets.add(up);
    let sent = false, answered = false, failure = null, events = 0, pending = [], over = false;
    // 每条转出去的请求都要有一句下文：换新版时靠日志数得出手上还有没有请求
    const end = (row) => { if (over) return; over = true; log({ ...entry, ...row, ms: Date.now() - started }); };
    up.on('connect', () => {
      if (client.destroyed) return up.destroy();
      sent = true;
      log({ ...entry, event: 'forwarded' });
      up.write(line);
    });
    up.on('data', (chunk) => {
      const at = chunk.lastIndexOf(NEWLINE);
      if (at < 0) { pending.push(chunk); return; }
      // 只交付完整的行，断在半行时调用方不会读到残缺 JSON
      const lines = Buffer.concat([...pending, chunk.subarray(0, at + 1)]);
      pending = at + 1 < chunk.length ? [chunk.subarray(at + 1)] : [];
      answered = true; events++;
      if (!client.write(lines)) { up.pause(); client.once('drain', () => up.resume()); }
    });
    up.on('error', (e) => { failure = e.code ?? e.name; });
    up.on('close', () => {
      sockets.delete(up);
      client.off('close', onClientClose);
      if (client.destroyed) { end({ event: 'client_closed', sent, answered }); return; } // 对方先断了，只是它的 close 还没到
      if (answered) {
        const partial = pending.length > 0;
        end({ event: 'finished', chunks: events, ...(partial && { partial }), ...(failure && { error: failure }) });
        client.end();
        return;
      }
      const code = sent ? 'gateway_upstream_interrupted' : 'gateway_upstream_unavailable';
      const kind = guarded || !['query', 'report'].includes(entry.category) ? '先查一下实际状态再决定，不要直接重发' : '可以重试';
      const message = sent
        ? `${method} 已经发给 Herdr，但没收到完整答复连接就断了，执行没执行不确定。网关没有重发，也没有改走直连。${kind}。`
        : `网关连不上 Herdr，请求（${method}）没有发出去，这条命令没有执行。网关没有改走直连。`;
      end({ event: 'failed', code, ...(failure && { error: failure }) });
      client.end(errorLine(id, code, message));
    });
    const onClientClose = () => {
      end({ event: 'client_closed', sent, answered });
      up.destroy();
    };
    client.on('close', onClientClose);
  }

  return {
    listenPipe, upstreamPipe,
    /** 手上还连着几个请求，订阅也算。 */
    active: () => active,
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPipe, () => { server.off('error', reject); log({ event: 'started' }); resolve(); });
    }),
    stop: () => new Promise((resolve) => {
      stopping = true;
      for (const s of sockets) s.destroy();
      server.close(() => { log({ event: 'stopped' }); resolve(); });
    }),
  };
}
