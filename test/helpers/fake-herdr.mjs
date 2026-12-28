// 假的 Herdr：照真实 0.9.5 的行为，每条连接只处理第一行、回一行就关；订阅一直开着。
import net from 'node:net';
import { pipeName } from '../../src/gateway.mjs';

// 真实 0.9.5 的 ping 答复；命令行每次先靠它核对版本，再发真正的命令
const PONG = { type: 'pong', version: '0.9.5', protocol: 22, capabilities: {
  live_handoff: false, detached_server_daemon: false, endpoint_protocol_generation: 1,
  surface_interest: true, health_check: true, ssh_agent_registration: false,
} };

export async function fakeHerdr(address, { reply } = {}) {
  const requests = [], subscribers = new Set(), sockets = new Set();
  let stopping = false;
  const server = net.createServer((socket) => {
    if (stopping) { socket.on('error', () => {}).destroy(); return; }
    sockets.add(socket);
    socket.on('error', () => {}).on('close', () => { sockets.delete(socket); subscribers.delete(socket); });
    let text = Buffer.alloc(0), done = false;
    socket.on('data', (chunk) => {
      text = Buffer.concat([text, chunk]);
      const at = text.indexOf(10);
      if (done || at < 0) return;
      done = true;
      const raw = text.subarray(0, at + 1).toString('utf8'), request = JSON.parse(raw);
      requests.push({ raw, request, extra: text.length - at - 1 });
      if (reply?.(socket, request, raw)) return;
      if (request.method === 'events.subscribe') {
        subscribers.add(socket);
        socket.write(JSON.stringify({ id: request.id, result: { type: 'subscription_started' } }) + '\n');
      } else if (request.method === 'ping') {
        socket.end(JSON.stringify({ id: request.id, result: PONG }) + '\n');
      } else {
        socket.end(JSON.stringify({ id: request.id, result: { type: 'ok', echo: request.method } }) + '\n');
      }
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(pipeName(address), resolve));
  return {
    requests, subscribers,
    emit: (event) => { for (const s of subscribers) s.write(JSON.stringify(event) + '\n'); },
    stop: () => new Promise((resolve) => { stopping = true; for (const s of sockets) s.destroy(); server.close(resolve); }),
  };
}

/** 发一段原始内容，收到连接关闭为止。 */
export function send(address, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipeName(address), () => socket.write(text));
    const parts = [];
    socket.on('data', (d) => parts.push(d)).on('error', reject)
      .on('close', () => resolve(Buffer.concat(parts).toString('utf8')));
  });
}
export const call = async (address, method, params = {}, id = 'r1') =>
  JSON.parse(await send(address, JSON.stringify({ id, method, params }) + '\n'));
