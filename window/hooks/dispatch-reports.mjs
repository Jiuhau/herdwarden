import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { HANDOFF_ROOT, herdrCall, identifyWindow, paneIdentity, sameWindow } from '../bin/window-identity.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { realHerdr } from '../bin/herdr-real.mjs';

const ROOT = path.join(HANDOFF_ROOT, '.dispatch-reports');
const ID = /^[a-f0-9]{64}$/;
const PANE = /^w[0-9a-z]+:p[0-9a-z]+$/i;
const hash = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const taskKey = (task) => hash(pathKey(task));
export const reportDirectory = (task, root = ROOT) => path.join(root, taskKey(task));
function pathKey(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw Error('需要绝对任务路径');
  return process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);
}
const samePath = (a, b) => Boolean(a && b && pathKey(a) === pathKey(b));
const windowKey = (w) => hash(w.paneId, w.terminalId, w.workspaceId, w.client, w.sessionId);

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

// Publish complete files only, without replacing another process's winner. Shared Windows store is on NTFS.
function once(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'wx');
    try { fs.writeFileSync(fd, JSON.stringify(value) + '\n', 'utf8'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, file); return true; }
    catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
function jsonFiles(dir) {
  try { return fs.readdirSync(dir).filter((n) => /^[a-f0-9]{64}\.json$/.test(n)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

// CLI callers run in their own terminal. Bind to pane current, never to the focused pane or a title.
// Hooks instead pass a session ID from their native payload via identifyWindow directly.
export function cliWindow({ env = process.env, herdr = (...args) => herdrCall(env, ...args), ...deps } = {}) {
  if (env.HERDR_ENV !== '1' || !PANE.test(env.HERDR_PANE_ID || '')) return null;
  try {
    const current = paneIdentity(herdr('pane', 'current')?.result?.pane);
    if (current?.paneId !== env.HERDR_PANE_ID || !current.sessionId) return null;
    return identifyWindow({ env, herdr, client: current.client, sessionId: current.sessionId, ...deps });
  } catch { return null; }
}

export function probeWindow(w, herdr, { strict = false } = {}) {
  try {
    const pane = herdr('pane', 'get', w.paneId)?.result?.pane;
    const info = paneIdentity(pane);
    if (info?.paneId !== w.paneId) return 'unknown';
    // Same native session after a Herdr restart is the same window; without a session, a new terminal means replaced.
    if (info.sessionId ? !sameWindow(info, w) : info.terminalId !== w.terminalId) return 'gone';
    return sameWindow(info, w) ? 'live' : 'unknown';
  } catch (e) {
    // Existing handoff callers also use the legacy throwing Herdr wrapper; strict needs the typed result from runtimeHerdr.
    return (e?.code === 'pane_not_found' || (!strict && /\bpane_not_found\b/i.test(String(e?.message || ''))))
      ? 'gone' : 'unknown';
  }
}

export function runtimeHerdr(env = process.env) {
  return (...args) => {
    // Keep Herdr's structured diagnostics, which distinguish a closed pane from transport failure.
    const real = realHerdr(env);
    const r = spawnSync(real.bin, args, { env: real.env, encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.error) throw r.error;
    const raw = (r.stdout || '').trim();
    const stderr = (r.stderr || '').trim();
    let j;
    try { j = raw && JSON.parse(raw); } catch {}
    // Native Herdr CLI 0.9.5 writes structured socket errors to stderr.
    // Do not treat unstructured stderr or a timed out request as proof of exit.
    if (r.status !== 0 && !j?.error && stderr) {
      try {
        const diagnostic = JSON.parse(stderr);
        if (diagnostic?.error && typeof diagnostic.error.code === 'string') j = diagnostic;
      } catch {}
    }
    if (j?.ok === false || j?.error) {
      const error = Error(JSON.stringify(j.error || j));
      error.code = j.error?.code;
      throw error;
    }
    if (r.status !== 0) throw Error(raw + ' ' + stderr);
    if (!raw && args[0] === 'notification') return {};
    if (!j) throw Error('Herdr 未返回结构化结果');
    return j;
  };
}

/** 顺着续窗登记找现在该算谁的：前任确实退了、继任还开着才算过去。 */
export const followHandoff = (links) => (owner, probe) => {
  const successor = links.follow(owner, probe);
  return sameWindow(successor, owner) || probe(successor) === 'live' ? successor : owner;
};

export function createReportStore({ root = ROOT, now = Date.now,
  resolveHandoff = root === ROOT && process.env.HERDR_ENV === '1' ? followHandoff(createHandoffLinks()) : (owner) => owner,
  probe: askHerdr = (w) => probeWindow(w, runtimeHerdr()),
} = {}) {
  // 一遍检查里问过的。一份登记一份登记地查归属时，主窗就那么几个，同一个窗口只问一次 Herdr。
  // 只在 pass 里记，出来就丢：两遍之间不共用，中途的变化下一遍看得到。
  let asked = null;
  const once_ = (map, key, ask) => { if (!map.has(key)) map.set(key, ask()); return map.get(key); };
  function pass(run) {
    if (asked) return run();
    asked = { probes: new Map(), moved: new Map(), paths: new Map() };
    try { return run(); } finally { asked = null; }
  }
  const probeOnce = (w) => (asked ? once_(asked.probes, windowKey(w), () => askHerdr(w)) : askHerdr(w));
  function resolve(owner) {
    if (!asked) return resolveHandoff(owner, askHerdr);
    // 没挪动的记 null，各自拿回自己那份登记里的窗口
    return once_(asked.moved, windowKey(owner), () => {
      const next = resolveHandoff(owner, probeOnce);
      return sameWindow(next, owner) || next === owner ? null : next;
    }) ?? owner;
  }
  // 续窗登记上从这个窗口往后可能落到的几个：当作前任全退了走一遍，沿途问到的都算。不问 Herdr。
  function onward(owner) {
    const walk = () => {
      const seen = [];
      seen.push(resolveHandoff(owner, (w) => { seen.push(w); return 'gone'; }));
      return seen.filter((w) => !sameWindow(w, owner) && w !== owner);
    };
    return asked ? once_(asked.paths, windowKey(owner), walk) : walk();
  }
  const dir = (task) => reportDirectory(task, root);
  const point = (task) => path.join(dir(task), 'binding.json');
  const records = (task) => path.join(dir(task), 'records');
  const flag = (task, stream, id) => path.join(dir(task), stream, id + '.json');
  const binding = (task) => read(point(task));
  const reportFile = (task) => path.join(path.dirname(task), '回报.md');
  function ownerOf(b) {
    let owner = b.owner;
    const visited = new Set();
    for (;;) {
      const key = windowKey(owner);
      if (visited.has(key)) throw Error('回报接管出现循环');
      visited.add(key);
      const entry = read(flag(b.task, 'adoptions', key));
      if (!entry) {
        const live=resolve(owner);
        if (sameWindow(owner,live)) return live;
        owner=live;
        continue;
      }
      if (!sameWindow(entry.from, owner) || !sameWindow(entry.to, entry.to)) throw Error('回报接管记录损坏');
      owner = entry.to;
    }
  }

  /** false 表示 ownerOf(b) 肯定不是 w，不用去问 Herdr。记录有毛病、绕成圈、拿不准的一律 true，照常查、照常报错。 */
  function mayOwn(b, w) {
    const done = new Set(), path_ = new Set();
    const reach = (owner) => {
      if (sameWindow(owner, w)) return true;
      const key = windowKey(owner);
      if (path_.has(key)) return true;
      if (done.has(key)) return false;
      path_.add(key);
      const entry = read(flag(b.task, 'adoptions', key));
      if (entry && (!sameWindow(entry.from, owner) || !sameWindow(entry.to, entry.to))) return true;
      if ([...(entry ? [entry.to] : []), ...onward(owner)].some(reach)) return true;
      path_.delete(key); done.add(key);
      return false;
    };
    try { return reach(b.owner); } catch { return true; }
  }

  // An independent principal can publish its own assignment result. This
  // binding does not register a managed child or any pane-control rights.
  function prepareReturn(task, owner, reporter) {
    if (!sameWindow(owner,owner) || !sameWindow(reporter,reporter) || sameWindow(owner,reporter))
      throw Error('独立窗回传必须绑定两个不同的已核验会话');
    const target = path.resolve(task);
    once(point(task), { version:1,task:target,owner:snapshotWindow(owner),ledger:'',
      returnReporter:snapshotWindow(reporter),at:now() });
    const b = binding(task);
    if (!sameWindow(b.owner,owner) || !sameWindow(b.returnReporter,reporter) || !samePath(b.task,task))
      throw Error('该任务与已有的回传绑定不同');
  }
  function reporterOf(binding) {
    return binding?.returnReporter ? resolve(binding.returnReporter) : null;
  }

  function latest(task) {
    return jsonFiles(records(task)).map((name) => read(path.join(records(task), name)))
      .filter(Boolean).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.at - b.at || a.id.localeCompare(b.id)).at(-1);
  }
  function adopt(task, { ledger, fromPane, next, probe, supervised }) {
    const b = binding(task);
    if (!b || !samePath(b.ledger, ledger)) return false;
    if (!next?.verified || !next.canDispatch || !['ordinary', 'main'].includes(next.role) || probe(next) !== 'live') {
      throw Error('新主窗身份未核验');
    }
    const previous = ownerOf(b);
    if (sameWindow(previous, next)) return false;
    const manual = supervised && sameWindow(supervised.source,previous) && supervised.recheck() === true;
    if (fromPane !== previous.paneId || (!manual && previous.workspaceId !== next.workspaceId)) throw Error('旧主窗面板或工作区不匹配');
    if (!manual && probe(previous) !== 'gone') throw Error('不能确认原主窗已退出或已换会话，未接管');
    // Only store the immutable identity, not environment, registration or titles.
    const to = snapshotWindow(next);
    if (read(flag(task, 'adoptions', windowKey(to))) || sameWindow(to,b.owner)) throw Error('禁止循环接管');
    if (!once(flag(task, 'adoptions', windowKey(previous)), { from: previous, to, at: now() })) {
      throw Error('此任务已被另一窗口接管，未覆盖');
    }
    return true;
  }

  function publish(task, { caller, toPane, from, file, summary, disposition, probe, refusal = null }) {
    const b = binding(task);
    if (!b?.returnReporter || !caller?.verified || !samePath(file, reportFile(task))) throw Error('发起窗或回报路径不匹配，没有投递');
    if (!sameWindow(reporterOf(b),caller) || probe?.(caller) !== 'live') throw Error('独立窗回传身份变化');
    const owner = ownerOf(b);
    if (![b.owner.paneId, owner.paneId].includes(toPane)) throw Error('回报目标不是派活绑定或显式接管主窗');
    if (!['wait', 'done'].includes(disposition) || !String(summary || '').trim() || !String(from || '').trim()) {
      throw Error('回报状态、摘要或窗口名无效');
    }
    const fd = fs.openSync(file, 'r');
    let body, version;
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      body = fs.readFileSync(fd);
      const after = fs.fstatSync(fd, { bigint: true });
      const current = fs.statSync(file, { bigint: true });
      const tag = (s) => [s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String).join(':');
      if (tag(before) !== tag(after) || tag(after) !== tag(current)) throw Error('回报正在写入，请完成后重试');
      version = tag(after);
    } finally { fs.closeSync(fd); }
    if (!body.toString('utf8').trim()) throw Error('回报原件为空');
    const id = hash(taskKey(task), version, createHash('sha256').update(body).digest('hex'));
    const p = path.join(records(task), id + '.json');
    const candidate = { id, task: b.task, child: snapshotWindow(caller), at: now(), from, file, summary, disposition,
      return_only:true,
      ...(refusal ? {refusal:{reason:refusal.reason, ...(refusal.partial ? {partial:true} : {})}} : {}),
      // The original can be rewritten later. Keep its exact version in the single persistent record.
      bodyUtf8: body.toString('utf8') };
    const fresh = once(p, candidate);
    const record = fresh ? candidate : read(p);
    if (record.disposition !== disposition || record.summary !== summary || !sameWindow(record.child, caller) ||
        (record.refusal?.reason ?? null) !== (refusal?.reason ?? null) ||
        (record.refusal?.partial ?? false) !== (refusal?.partial ?? false)) {
      throw Error('同一回报文件版本已用不同状态、摘要或身份登记，未覆盖也未重发');
    }
    return { record, fresh };
  }

  function notify(record, { probe, show }) {
    const b = binding(record.task);
    if (!b) return 'unrouted';
    const owner = ownerOf(b);
    if (probe(owner) !== 'live') return 'unrouted';
    if (!once(flag(record.task, 'notification-attempts', record.id), { at: now(), owner })) return 'already-attempted';
    let result = 'failed-or-unknown';
    try {
      const action = record.refusal ? (record.refusal.partial ? '部分没做' : '没做，说了理由')
        : record.disposition === 'wait' ? '等你拍板' : '有回报';
      show('notification', 'show', record.from + ' ' + action, '--body',
        '主窗 ' + owner.paneId + ' · ' + record.summary.slice(0, 120) + ' · #' + record.id.slice(0, 12),
        '--sound', record.disposition === 'wait' ? 'request' : 'done');
      result = 'shown';
    } catch {}
    once(flag(record.task, 'notification-results', record.id), { at: now(), result });
    return result;
  }

  // 旧子窗那套留下的工具通知（补充消息没送到、子窗被手动关掉），现在只读不写。
  const notices = (task) => path.join(dir(task), 'notices');

  function tasks() {
    try { return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && ID.test(e.name))
      .map((e) => read(path.join(root, e.name, 'binding.json'))).filter(Boolean).map((b) => b.task); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  }
  // includeConsumed callers read "the last report"; they see notices only on request.
  function list(task, actor, probe, { includeConsumed = false, since = 0, withNotices = !includeConsumed } = {}) {
    const b = binding(task);
    if (!actor?.verified || !b || !sameWindow(ownerOf(b), actor) || probe(actor) !== 'live') return [];
    const extra = withNotices ? jsonFiles(notices(task)).map((n) => read(path.join(notices(task), n))) : [];
    return jsonFiles(records(task)).map((n) => read(path.join(records(task), n))).concat(extra)
      .filter((r) => r && r.at >= since && (includeConsumed || !read(flag(task, 'model-receipts', r.id))))
      // 同一毫秒的：回报在前、通知在后（通知说的是回报之后的事），同一类按文件名
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.at - b.at || !!a.notice - !!b.notice || a.id.localeCompare(b.id));
  }
  function take({ actor, probe, task, since, channel, limit = 20 }) {
    // 开着的旧会话和主动取件抢同一张签收条，一份回报只交给模型一次。
    const out = [];
    if (!actor?.verified) return out;
    return pass(() => {
    for (const t of task ? [task] : tasks()) {
      for (const r of list(t, actor, probe, { since })) {
        if (out.length >= limit) return out;
        if (!sameWindow(ownerOf(binding(t)), actor) || probe(actor) !== 'live') return out;
        if (once(flag(t, 'model-receipts', r.id), { at: now(), actor: snapshotWindow(actor), channel })) out.push(r);
      }
    }
    return out;
    });
  }
  function wasTaken(task, id) {
    return ID.test(id || '') && Boolean(read(flag(task, 'model-receipts', id)));
  }
  return { prepareReturn, binding, ownerOf, reporterOf, adopt, publish, notify, tasks, list, take, latest, wasTaken, pass, mayOwn };
}

/** 一遍里连着查好几份登记的归属，都包在这里头。测试用的假登记没有 pass，直接跑。 */
export const inOnePass = (store, run) => (store?.pass ? store.pass(run) : run());

export function snapshotWindow(w) {
  const { paneId, tabId, workspaceId, terminalId, client, sessionId } = w;
  return { paneId, tabId, workspaceId, terminalId, client, sessionId };
}
