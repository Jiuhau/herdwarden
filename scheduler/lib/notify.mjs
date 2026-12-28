// 通知主窗和用户。消息早就落库了，这里只管叫人：送不到就留在收件箱，隔得越来越久再试，不刷屏。
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';

const RUNNER = path.join(import.meta.dirname, 'notify-run.mjs');
const brief = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };

// 什么都不送，消息留在收件箱
export class NullNotifier { async window() { return { how: null }; } async toast() { return false; } }
// 测试替身。reply 决定每次怎么回
export class RecordingNotifier {
  sent = []; toasts = []; reply = () => ({ how: 'woke' }); toastOk = true;
  async window(m) { this.sent.push(m); return this.reply(m); }
  async toast(m) { this.toasts.push(m); return this.toastOk; }
}
// 真的去叫：每次另起一个小进程跑公共脚本。它卡住、崩掉都不影响调度程序，改了脚本也不用重启。
export class WindowNotifier {
  constructor(module, { timeoutMs = 120_000, env = process.env } = {}) { Object.assign(this, { module, timeoutMs, env }); }
  window = (m) => this.#run('notifyWindow', m);
  toast = (m) => this.#run('toast', m);
  #run(fn, arg) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', RUNNER, this.module, fn], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.env });
      let out = '', err = '';
      const t = setTimeout(() => { child.kill(); reject(new Error(`通知 ${this.timeoutMs / 1000} 秒没回`)); }, this.timeoutMs);
      child.stdout.setEncoding('utf8').on('data', (d) => { out += d; }); child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-600); });
      child.stdin.on('error', () => {});
      child.on('error', (e) => { clearTimeout(t); reject(e); });
      child.on('close', (code) => { clearTimeout(t); try { resolve(JSON.parse(out.trim().split('\n').at(-1)).value); } catch { reject(new Error(`通知脚本没给结果（${code}）：${brief(err, 300)}`)); } });
      child.stdin.end(JSON.stringify(arg));
    });
  }
}

const LABEL = { background: '话说完了，还挂着后台命令', done: '做完', refused: '拒绝', quota: '没额度', crashed: '崩溃', failed: '出错', unclear: '结果不明', stopped: '被停', permission: '需要授权', 'partial-refusal': '有一部分拒绝', quiet: '很久没动静', 'late-reply': '做完后又交回新内容', delivery: '插话没核到送达', 'delivery-failed': '插话没送到', 'continue-wait': '等着续接', 'delivery-carried': '插话已拿原话另续一轮', unverified: '核不准，但还在动，没停它', 'cleanup-stuck': '要收尾，有进程清不掉' };
const DUE = "i.read_at IS NULL AND COALESCE(i.notified,'') NOT IN ('woke','self') AND i.at>?";

export class Outbox {
  #timers = new Map(); #busy = new Map(); #sweeping = null; #closed = false; #fails = 0;
  constructor({ store, notifier, settings, now, log, transfer, clientOf = () => null }) { Object.assign(this, { store, notifier, now, log, transfer, clientOf }); this.delay = settings.notifyDelayMs; this.retry = settings.notifyRetryMs; this.keep = settings.notifyKeepMs; }

  // 稍等一下再送，几乎同时到的几条并成一次
  poke(parent) {
    if (this.#closed || this.#timers.has(parent)) return;
    const t = setTimeout(() => { this.#timers.delete(parent); this.flush(parent); }, this.delay);
    t.unref(); this.#timers.set(parent, t);
  }
  // 巡检时叫一下：到点该重试的主窗，和还没弹出去的用户通知
  sweep() {
    if (this.#closed) return;
    for (const { parent } of this.store.all(`SELECT DISTINCT t.parent FROM inbox i JOIN tasks t ON t.id=i.task WHERE ${DUE} AND COALESCE(i.next_at,0)<=?`, this.now() - this.keep, this.now())) if (!this.#timers.has(parent)) this.flush(parent);
    this.#sweeping ??= this.#users().catch((e) => this.#failed(e)).finally(() => { this.#sweeping = null; });
  }
  // 没有任务归属的报警，只能直接弹给用户
  alert(key, text) { this.store.run('INSERT OR IGNORE INTO alerts VALUES(?,?,0,0)', key, text); this.sweep(); }

  flush(parent) {
    const run = (this.#busy.get(parent) ?? Promise.resolve()).then(() => this.#flush(parent)).catch((e) => this.#failed(e));
    this.#busy.set(parent, run);
    run.finally(() => { if (this.#busy.get(parent) === run) this.#busy.delete(parent); });
    return run;
  }
  async #flush(parent) {
    if (this.#closed) return;
    const rows = this.store.all(`SELECT i.id,i.kind,i.summary,i.tries,i.next_at,t.name,t.parent_client client FROM inbox i JOIN tasks t ON t.id=i.task WHERE t.parent=? AND ${DUE} ORDER BY i.id`, parent, this.now() - this.keep);
    if (!rows.some((r) => (r.next_at ?? 0) <= this.now())) return;
    const shown = rows.slice(-5).map((r) => `「${brief(r.name, 40)}」${['failed', 'crashed', 'line-wait', 'continue-wait', 'delivery-failed', 'delivery-carried', 'unverified', 'cleanup-stuck'].includes(r.kind) ? r.summary : LABEL[r.kind] ?? r.kind}`).join('，');
    const text = `【后台任务消息】${shown}${rows.length > 5 ? ` 等 ${rows.length} 条` : ''}。请调用 agent_control（旧连接 agent_tasks）的 inbox 查看并处理，完整结果用 result 取。`;
    // 同一批消息编号不变，重试不会再弹第二次；来了新消息才算新的一批
    const key = 'tasks-' + createHash('sha256').update(parent + ':' + rows.map((r) => r.id).join()).digest('hex').slice(0, 24);
    // 不知道主窗是哪家就叫不了窗口，至少弹桌面通知，不能悄悄没了
    const client = rows.at(-1).client ?? this.clientOf(parent);
    let r = null; try { r = client ? await this.notifier.window({ client, sessionId: parent, text, key }) : await this.notifier.toast({ title: '后台任务有消息', text, key }) ? { how: 'toast' } : null; } catch (e) { this.#failed(e); }
    if (this.#closed) return;
    const how = ['woke', 'toast', 'gone'].includes(r?.how) ? r.how : null;
    this.store.tx(() => { for (const x of rows) this.store.run('UPDATE inbox SET notified=COALESCE(?,notified),tries=tries+1,next_at=? WHERE id=?', how, this.#next(x.tries), x.id); });
    this.store.event(null, 'notified', { parent, how, ids: rows.map((x) => x.id) });
    // 主窗已续窗：任务跟过去，没读的消息也一起
    if (r?.sessionId && r.sessionId !== parent) this.transfer({ from: parent, to: r.sessionId, toName: r.name ?? null, toClient: r.client ?? null, told: how === 'woke' });
  }
  #next(tries) { return this.now() + this.retry[Math.min(tries, this.retry.length - 1)]; }

  async #users() {
    for (const r of this.store.all('SELECT i.id,i.summary,t.name,i.user_next,i.user_tries FROM inbox i JOIN tasks t ON t.id=i.task WHERE i.for_user=1 AND i.user_notified IS NULL AND i.read_at IS NULL')) {

      if (r.user_next > this.now()) continue;
      const ok = await this.notifier.toast({ title: '后台任务要你定', text: `${brief(r.name, 40)}：${brief(r.summary, 160)}`, key: 'user-' + r.id }).catch((e) => this.#failed(e));
      if (this.#closed) return;
      if (ok) { this.store.run('UPDATE inbox SET user_notified=? WHERE id=?', this.now(), r.id); }
      else this.store.run('UPDATE inbox SET user_tries=user_tries+1,user_next=? WHERE id=?', this.#next(r.user_tries), r.id);
    }
    for (const a of this.store.all('SELECT * FROM alerts')) {
      const { key } = a;
      if (a.next > this.now()) continue;
      const ok = await this.notifier.toast({ title: '后台调度程序', text: brief(a.text, 200), key }).catch((e) => this.#failed(e));
      if (this.#closed) return;
      if (ok) this.store.run('DELETE FROM alerts WHERE key=?', key);
      else this.store.run('UPDATE alerts SET tries=tries+1,next=? WHERE key=?', this.#next(a.tries), key);
    }
  }
  #failed(e) { if (this.#fails++ % 20 === 0) this.log('通知没送到，留在收件箱稍后再试：' + (e?.message ?? e)); return false; }

  async close() {
    this.#closed = true;
    for (const t of this.#timers.values()) clearTimeout(t);
    await Promise.race([Promise.allSettled([...this.#busy.values(), this.#sweeping]), new Promise((r) => setTimeout(r, 3000).unref())]);
  }
}
