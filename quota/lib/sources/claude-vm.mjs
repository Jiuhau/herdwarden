import http from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import tls from 'node:tls';
import { loadConfig } from '../../../src/config.mjs';
import { clientLine } from '../lines.mjs';
import { getJson } from './https.mjs';

const api = 'api.anthropic.com';
const authority = api + ':443';

// The CONNECT request contains no account data. The API request is only
// written to a TLS socket on this tunnel. Never use Node's default dialer.
export class ClaudeVmAgent extends HttpsAgent {
  constructor(timeoutMs, { port }) {
    super({ proxyEnv: {}, keepAlive: false });
    this.timeoutMs = timeoutMs;
    this.port = port;
  }

  createConnection(options, done) {
    if (options.host !== api || Number(options.port) !== 443) {
      done(new Error('Claude 额度目标不符合预期'));
      return;
    }
    const tunnel = http.request({
      agent: new http.Agent({ proxyEnv: {}, keepAlive: false }),
      host: '127.0.0.1', port: this.port, method: 'CONNECT', path: authority,
      headers: { Host: authority }, signal: AbortSignal.timeout(this.timeoutMs)
    });
    let completed = false;
    const finish = (error, socket) => {
      if (completed) return socket?.destroy();
      completed = true;
      done(error, socket);
    };
    tunnel.once('error', finish);
    tunnel.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || head.length || completed) {
        socket.destroy();
        finish(new Error('隧道拒绝连接'));
        return;
      }
      try {
        finish(null, tls.connect({ socket, servername: api, rejectUnauthorized: true }));
      } catch (error) {
        socket.destroy();
        finish(error);
      }
    });
    tunnel.end();
  }
}

// 走本机隧道这条专线的账号
export const viaVm = (client, route) => Boolean(clientLine(client, route)?.tunnel);
const tunnelPort = () => Object.values(loadConfig().lines).map(line => line.clients?.claude?.tunnel?.port).find(Boolean);

// 线路是否就绪（只读）：和启动器同一个口径，/ready 回 204 才算。不走任何代理
export const vmReady = async (options) => await vmState(options) === true;

// true 通；false 明确没通（回了别的状态码，或端口上没人听）；null 没查出来（超时等）
export function vmState({ port = tunnelPort(), timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    http.get({
      agent: new http.Agent({ proxyEnv: {}, keepAlive: false }),
      host: '127.0.0.1', port, path: '/ready', signal: AbortSignal.timeout(timeoutMs)
    }, (res) => { res.resume(); resolve(res.statusCode === 204); })
      .on('error', (error) => resolve(error.code === 'ECONNREFUSED' ? false : null));
  });
}

export function getClaudeUsage(headers, timeoutMs, tunnel, onFailure) {
  return getJson('https://' + api + '/api/oauth/usage', headers, timeoutMs,
    tunnel ? new ClaudeVmAgent(timeoutMs, tunnel) : undefined, onFailure);
}
