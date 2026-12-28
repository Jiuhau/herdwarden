// The status line is time-limited. Never run Herdr synchronously from it.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');

// 设置模块只在真要写缓存时才读；读不了就放弃这次信号，状态栏不能因此报错
const cacheRoot = (env) => env.AI_WINDOW_TITLE_CACHE || path.join(require('../lib/settings.mjs').SETTINGS.cache, 'ai-window-title');
const signatureOf = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// 这一次交名（内容和写入时间都对得上）状态栏那条路是不是已经发过改名命令。发过就不该再发。
function wasSubmitted(pending, generation, env = process.env) {
  const tail = '.' + signatureOf(['idle-rename', pending, generation]) + '.submitted';
  try { return fs.readdirSync(cacheRoot(env)).some((name) => name.endsWith(tail)); } catch { return false; }
}

// 发改名命令前占位，状态栏和巡查两条路共用。文件名只由签名决定：两边的 Herdr 地址可能不同。
// 旧版按「缓存文件名.签名.submitted」占位，同样认。
function claimSubmit(signature, env = process.env) {
  const root = cacheRoot(env);
  fs.mkdirSync(root, { recursive: true });
  if (fs.readdirSync(root).some((name) => name.endsWith('.' + signature + '.submitted'))) return false;
  try {
    fs.writeFileSync(path.join(root, 'claim.' + signature + '.submitted'), '', { flag: 'wx' });
    return true;
  } catch (e) { if (e.code !== 'EEXIST') throw e; return false; }
}

function cacheFile(client, sessionId, env = process.env) {
  const root = cacheRoot(env);
  const key = createHash('sha256').update(JSON.stringify([env.HERDR_SOCKET_PATH, env.HERDR_PANE_ID, client, sessionId])).digest('hex');
  return path.join(root, key + '.json');
}

function signal(client, sessionId, observed, env = process.env) {
  if (env.HERDR_ENV !== '1' || !/^w[0-9a-z]+:p[0-9a-z]+$/i.test(env.HERDR_PANE_ID || '') ||
      !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(sessionId || '')) return;
  try {
    let pending, generation;
    // 改名要先登记、等它自己空闲时应用的客户端：看有没有登记过还没生效的名字
    const pendingFile = require('../../src/agents/index.mjs').agentOf(client).window?.naming?.pendingFile;
    if (pendingFile) {
      try {
        const file = pendingFile(os.homedir(), sessionId);
        const fd = fs.openSync(file, 'r');
        try { pending = fs.readFileSync(fd, 'utf8'); generation = fs.fstatSync(fd).mtimeMs; }
        finally { fs.closeSync(fd); }
      }
      catch (e) { if (e.code !== 'ENOENT') return; }
    }
    if (!pending && (typeof observed !== 'string' || !observed || observed.length > 80)) return;
    const file = cacheFile(client, sessionId, env);
    const signature = signatureOf(pending ? ['idle-rename', pending, generation] : ['observed', observed]);
    let previous;
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (previous?.signature === signature && (previous.complete || Date.now() - previous.at < (pending ? 16 * 60_000 : 60_000))) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ signature, at: Date.now() }));
    const request = Buffer.from(JSON.stringify({ client, sessionId, observed, pending, signature })).toString('base64url');
    const child = spawn(process.execPath, [path.join(__dirname, 'window-name.mjs'), '--observe-native', request], {
      env, detached: true, windowsHide: true, stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

module.exports = { signal, cacheFile, wasSubmitted, claimSubmit, signatureOf };
