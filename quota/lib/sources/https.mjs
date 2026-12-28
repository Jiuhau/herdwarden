import { Agent, get } from 'node:https';
import { httpFailure } from '../failure.mjs';
import { parseJson } from '../state.mjs';

// Ignore ambient proxies. Each call owns its agent, including a supplied tunnel.
// Resolves to the parsed body, or to null after telling `onFailure` why.
export async function getJson(url, headers, timeoutMs, agent = new Agent({ proxyEnv: {} }), onFailure = () => {}) {
  let failure = null, timedOut = false;
  const fail = value => { failure ??= value; };
  const broken = error => fail({ kind: timedOut || ['AbortError', 'TimeoutError'].includes(error?.name) ? 'timeout' : 'network' });
  try {
    const data = await new Promise(resolve => {
      const request = get(url, { agent, headers }, response => {
        if (response.statusCode !== 200) {
          fail(httpFailure(response.statusCode, response.headers['retry-after']));
          response.resume();
          resolve(null);
          return;
        }
        let body = '';
        response.setEncoding('utf8').on('data', chunk => {
          body += chunk;
          if (body.length > 1024 * 1024) {
            fail({ kind: 'content' });
            request.destroy();
          }
        });
        response.on('end', () => {
          const value = parseJson(body);
          if (value == null) fail({ kind: 'content' });
          resolve(value ?? null);
        });
        response.on('error', error => { broken(error); resolve(null); });
        response.on('aborted', () => { broken(); resolve(null); });
      });
      const timer = setTimeout(() => { timedOut = true; request.destroy(); }, timeoutMs);
      request.on('close', () => { clearTimeout(timer); broken(); resolve(null); });
      request.on('error', error => { broken(error); resolve(null); });
    });
    if (data === null && failure) onFailure(failure);
    return data;
  } finally {
    agent.destroy();
  }
}
