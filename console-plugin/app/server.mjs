#!/usr/bin/env node
// Herdwarden给中控台用的本机接口：额度、工作台、派活三页要的数据和操作。
//   node server.mjs serve   前台跑（装好后由中控台在后台拉起）
//   node server.mjs stop    让正在跑的那个退出
// 只听 127.0.0.1；每次启动换一个令牌，写在管家数据目录里只有本人读得到的文件夹中；不接受浏览器直接访问。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadSettings } from './settings.mjs';
import { Quota, pendingAccounts } from './quota.mjs';
import { Tasks } from './tasks.mjs';
import { Dispatch } from './dispatch.mjs';
import { Board } from './board.mjs';
import { Opener } from './opener.mjs';
import { focusWindow, readWindowMap, readWindowTalk } from './windows.mjs';
import { run, UserError } from './util.mjs';
import { BUILD } from '../../src/build.mjs';
import { announce, announced, request } from '../../src/running.mjs';

export const TASK_OPS = ['show', 'process', 'files', 'say', 'stop', 'collect', 'resume', 'transfer', 'takeover', 'release', 'permit', 'unpause', 'handled', 'ack', 'start', 'dismissAlert'];
const BODY_LIMIT = 256 * 1024;
const IDLE_MS = 60_000; // 中控台每几秒问一次提醒，这么久没人问就是关了

// 从某个 AI 会话里启动时（比如让 AI 装插件），这些变量会让采集、开窗串到那个会话上
const SESSION_MARKS = ['AGENT_TASK_ID', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'KIMI_SESSION_ID', 'KIMI_CODE_SESSION_ID'];
const SESSION_VARS = /^(AGENT_TASK_ID$|DISPATCH_|CLAUDECODE$|CLAUDE_|CODEX_|ANTIGRAVITY_|KIMI_|AI_POOL_ACCOUNT$|HERDR_(ENV|PANE_ID|TAB_ID|WORKSPACE_ID)$)/i;

export function cleanEnv(env) {
  const marked = SESSION_MARKS.some((name) => env[name]);
  for (const name of Object.keys(env)) {
    if (/^NODE_(OPTIONS|PATH)$/i.test(name) || (marked && SESSION_VARS.test(name))) delete env[name];
  }
  return env;
}

/** 令牌目录只留给自己和系统。 */
function lockDown(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') { fs.chmodSync(dir, 0o700); return; }
  const user = process.env.USERNAME;
  if (!user) return;
  spawnSync(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'icacls.exe'),
    [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], { windowsHide: true, stdio: 'ignore' });
}

export class Server {
  /** 测试可以换掉采集、任务、开窗等部件。 */
  constructor(settings, parts = {}) {
    this.settings = settings;
    this.token = randomBytes(24).toString('base64url');
    this.epoch = randomBytes(6).toString('hex');
    this.lastSeen = Date.now();
    this.quotaRev = 0;
    this.taskRev = 0;
    this.bumps = 0;
    this.changes = []; // 最近的任务变化，页面按序号取
    const focus = (pane) => focusWindow(settings, pane);
    const windows = (options) => readWindowMap(settings, options);
    this.focus = focus;
    this.windows = windows;
    this.quota = new Quota(settings, { collector: parts.collector, providerStatus: parts.providerStatus, onChange: () => { this.quotaRev++; }, idle: () => this.idle() });
    this.tasks = new Tasks(settings, { onChange: (event) => this.tasksChanged(event), windows: () => windows({ live: true }), focus,
      herdr: parts.herdr, start: parts.startScheduler });
    this.dispatch = new Dispatch(settings, this.tasks);
    this.board = new Board(settings, this.tasks);
    this.opener = new Opener(settings, { focus, runner: parts.opener });
    this.openUrl = parts.openUrl || openUrl;
    this.notices = settings.notices;
  }

  /** 告知读不了只少它自己，别的待处理和提醒照常。 */
  fromNotices(read, fallback) {
    try { return this.notices ? read(this.notices) : fallback; } catch (error) {
      console.error(new Date().toISOString(), 'notices', error?.code || error?.message || error);
      return fallback;
    }
  }

  async pending() {
    const result = await this.tasks.pending(this.quota.rows);
    const rows = this.fromNotices(notices => notices.pending(), []);
    let panes = [];
    if (this.settings.liveWindows && rows.some(row => row.pane)) {
      try {
        const live = await this.tasks.runHerdr(['pane', 'list'], 3);
        if (Array.isArray(live.panes)) panes = live.panes;
      } catch { /* 核不准身份时仍显示事项 */ }
    }
    const items = rows.map(({ id, title, text, pane, session, at }) => {
      const current = panes.find(p => p.pane_id === pane);
      const liveSession = current?.agent_session?.kind === 'id' ? current.agent_session.value : null;
      const present = current && (!session || !liveSession || liveSession === session);
      return { id: 'window:' + id, kind: 'window', notice: id, title, text, pane: present ? pane : null, at };
    });
    return { ...result, items: [...result.items, ...items] };
  }

  dismissNotice(id) {
    if (!this.fromNotices((notices) => (notices.dismiss(id), true), false)) throw new UserError('保存失败，请重试');
    return { ok: true };
  }

  idle() { return Date.now() - this.lastSeen > IDLE_MS; }

  tasksChanged(event) {
    this.taskRev++;
    this.changes.push({ rev: this.taskRev, ...event });
    if (this.changes.length > 200) this.changes.shift();
  }

  changedSince(since) {
    if (!Number.isInteger(since) || since >= this.taskRev) return { rev: this.taskRev, all: false, tasks: [] };
    const rows = this.changes.filter((c) => c.rev > since);
    const missed = !rows.length || rows[0].rev !== since + 1;
    return { rev: this.taskRev, all: missed || rows.some((c) => c.all), tasks: [...new Set(rows.flatMap((c) => c.tasks))] };
  }

  /** 页面没开着时，铃铛和托盘靠这个记号知道要重数一遍。 */
  alerts() {
    const accounts = createHash('sha256').update(JSON.stringify(pendingAccounts(this.quota.rows, this.quota.registry()))).digest('hex').slice(0, 12);
    const notices = this.fromNotices((n) => n.stamp(), '');
    return { pages: {}, todo: `${this.epoch}.${this.taskRev}.${this.bumps}.${accounts}.${notices}` };
  }

  get(route, query) {
    switch (route) {
      case 'health': return { ok: true, epoch: this.epoch, ...(BUILD?.version && { version: BUILD.version }) };
      case 'state': return { ...this.quota.snapshot(), rev: this.quotaRev, epoch: this.epoch };
      case 'changes': {
        this.quota.syncStored();
        return { ok: true, epoch: this.epoch, quota: this.quotaRev,
          tasks: this.changedSince(query.has('since') ? Number(query.get('since')) : NaN) };
      }
      case 'alerts': return this.alerts();
      case 'todo': return this.pending();
      case 'tasks': return this.tasks.snapshot();
      case 'window-map': return this.windows({ live: query.get('live') === '1' });
      case 'accounts': return this.dispatch.choices();
      case 'sign-in': return { signedIn: this.quota.signedIn() };
      case 'cron': return this.tasks.call('cron', { action: 'list' });
      case 'wakeup': return this.tasks.call('wakeup', { action: 'list' });
      case 'dispatch': return this.dispatch.snapshot();
      case 'board': return this.board.snapshot({ window: query.get('window') || null });
      default: return undefined;
    }
  }

  post(route, body) {
    if (route.startsWith('tasks/')) {
      const op = route.slice(6);
      if (!TASK_OPS.includes(op)) return undefined;
      return Promise.resolve(this.tasks[op](body)).then((result) => {
        if (['permit', 'unpause', 'handled', 'ack', 'transfer', 'dismissAlert'].includes(op)) this.bumps++;
        return result;
      });
    }
    switch (route) {
      case 'refresh': this.quota.refresh(body.fresh !== false); return { ok: true };
      case 'order': return this.quota.setOrder(body.order);
      case 'notices/dismiss': return this.dismissNotice(body.id);
      case 'open-verification': {
        const url = this.quota.verificationUrl(body.account);
        return Promise.resolve(this.openUrl(url)).then(() => {
          this.quota.noteVerificationOpened();
          return { ok: true, message: '已在浏览器打开 Google 验证，完成后请点击刷新' };
        });
      }
      case 'focus-window': return this.focus(body.paneId);
      case 'window-talk': return readWindowTalk(body.client, body.session);
      case 'agents/open': return this.opener.open(body);
      case 'cron': case 'wakeup': return this.tasks.call(route, body, 40);
      case 'board/save': { const done = this.board.save(body); this.bumps++; return done; }
      case 'access/dispatch': return this.changeRegistry(this.dispatch.setDispatch(body.account, body.dispatch));
      case 'access/restore-schedule': return this.changeRegistry(this.dispatch.restoreSchedule(body.account));
      default: return undefined;
    }
  }

  async changeRegistry(change) {
    await change;
    this.quota.refresh();
    this.quotaRev++;
    return { ok: true };
  }

  /** 验明来人再分派。返回 http.Server。 */
  listen(port = this.settings.port) {
    const server = http.createServer(async (request, response) => {
      const send = (status, value) => {
        const data = Buffer.from(JSON.stringify(value), 'utf8');
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length,
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(data);
      };
      try {
        const host = String(request.headers.host || '');
        const given = Buffer.from(String(request.headers.authorization || '')), wanted = Buffer.from('Bearer ' + this.token);
        // 页面经中控台后端转发过来，带 Origin 的一定是浏览器直接访问
        if (request.headers.origin !== undefined || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(403, { ok: false, error: '拒绝访问' });
        if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return send(401, { ok: false, error: '令牌无效' });
        const url = new URL(request.url, 'http://127.0.0.1');
        const route = url.pathname.slice(1);
        let body = {};
        if (request.method === 'POST') {
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > BODY_LIMIT) return send(413, { ok: false, error: '内容太长' });
            chunks.push(chunk);
          }
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, error: '请求格式错误' });
          if (route === 'shutdown') { send(200, { ok: true }); return void setImmediate(() => this.close()); }
        }
        this.lastSeen = Date.now();
        if (route !== 'health' && !(route === 'refresh' && request.method === 'POST')) this.quota.wake();
        const work = request.method === 'GET' ? this.get(route, url.searchParams) : request.method === 'POST' ? this.post(route, body) : undefined;
        if (work === undefined) return send(404, { ok: false, error: '没有这个接口' });
        return send(200, await work);
      } catch (error) {
        if (error instanceof UserError) return send(400, { ok: false, error: error.message, code: error.code });
        console.error(new Date().toISOString(), request.method, request.url?.split('?')[0], error?.stack || error);
        if (!response.headersSent) send(500, { ok: false, error: request.method === 'GET' ? '读取失败' : '操作失败' });
        return undefined;
      }
    });
    this.http = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); this.port = server.address().port; resolve(server); });
    });
  }

  /** 端口占到了才算自己是唯一的一个，这时才写令牌、开始干活。 */
  async start({ background = true } = {}) {
    await this.listen();
    for (const dir of new Set([this.settings.stateDir, path.dirname(this.settings.tokenFile)])) lockDown(dir);
    this.tasks.adopt();
    fs.writeFileSync(this.settings.tokenFile, this.token, { mode: 0o600 });
    this.unannounce = announce(this.settings.stateDir, { port: this.port, tokenFile: this.settings.tokenFile });
    if (background) {
      this.tasks.watch();
      this.quota.refresh();
    }
    return this;
  }

  close() {
    this.unannounce?.();
    this.quota.close();
    this.tasks.close();
    this.http?.close();
    this.http?.closeAllConnections();
  }
}

/** 用系统默认浏览器打开。网址只来自额度采集，且查过前缀。 */
async function openUrl(url) {
  if (process.platform !== 'win32') throw new UserError('无法打开默认浏览器');
  await run(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]);
}

/** 让正在跑的那个退出。只按它自己记下的端口和令牌找，没有记录就是没在跑，不去问默认端口。 */
export async function stop(settings) {
  const row = announced(settings.stateDir, [settings.stateDir, path.dirname(settings.tokenFile)]);
  return Boolean(row && (await request(row, 'shutdown'))?.ok);
}

if (import.meta.main) {
  const command = process.argv[2];
  cleanEnv(process.env);
  if (command === 'stop') {
    await stop(await loadSettings());
  } else if (command === 'serve') {
    const settings = await loadSettings();
    fs.mkdirSync(settings.stateDir, { recursive: true });
    const log = path.join(settings.stateDir, 'server.log');
    try { if (fs.statSync(log).size > 1_000_000) fs.renameSync(log, log + '.old'); } catch {}
    console.error = (...args) => { try { fs.appendFileSync(log, args.join(' ') + '\n'); } catch {} };
    process.on('uncaughtException', (error) => console.error(new Date().toISOString(), error?.stack || error));
    process.on('unhandledRejection', (error) => console.error(new Date().toISOString(), error?.stack || error));
    // 插件目录要能删掉、换掉，别占着它
    process.chdir(settings.stateDir);
    try { await new Server(settings).start(); } catch (error) {
      console.error(new Date().toISOString(), '没启动起来', error?.message || error);
      process.exitCode = error?.code === 'EADDRINUSE' ? 0 : 1;
    }
  } else {
    console.log('用法：node server.mjs serve|stop');
    process.exitCode = 1;
  }
}
