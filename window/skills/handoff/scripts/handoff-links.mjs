import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HANDOFF_ROOT, reportedSessionId, sameWindow } from '../../../bin/window-identity.mjs';

const rootPath = path.join(HANDOFF_ROOT, '.handoff-links');
const valid = (x) => sameWindow(x, x);
const sameTask = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

export function createHandoffLinks(root = rootPath) {
  const file = id => path.join(root, `${encodeURIComponent(id)}.json`);
  const isId = value => /^[a-z0-9][a-z0-9_:-]{0,127}$/i.test(value || '');
  const read = pane => readLink(pane, file(pane));
  function readLink(pane, target) {
    if (!/^w\w+:p\w+$/.test(pane || '')) return null;
    try {
      const link = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (link.version !== 1 || !valid(link.from) || !valid(link.to) || link.from.paneId !== pane ||
          link.from.tabId !== link.to.tabId || link.from.workspaceId !== link.to.workspaceId ||
          link.from.sessionId === link.to.sessionId || link.from.terminalId === link.to.terminalId) throw Error('续窗登记异常');
      return link;
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  // Herdr 会把关掉的面板号给新窗口用。登记按面板号存，认的是面板号加会话：新窗口要用这个号之前，
  // 别的会话留下的挪进 archive/，按编号追溯、欠着没移交的任务照样查得到。
  const archiveRoot = path.join(root, 'archive');
  const PARTS = ['.review', '.agy-pending', '.transfer', '']; // 继任登记最后挪：挪到一半断了，别的读者看到的还是原来那段关系
  const archived = (pane, sessionId, part = '') => path.join(archiveRoot, encodeURIComponent(`${pane}@${sessionId}`) + '.json' + part);
  const archivedNames = part => {
    try { return fs.readdirSync(archiveRoot).filter(name => name.endsWith('.json' + part)); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  };
  const archivedPane = name => decodeURIComponent(name.slice(0, name.indexOf('.json'))).split('@')[0];
  /** 这个窗口自己的继任登记，挪走了的也算。 */
  const linkOf = w => {
    const link = read(w.paneId);
    return link && sameWindow(link.from, w) ? link : readLink(w.paneId, archived(w.paneId, w.sessionId));
  };
  /** 面板号换成 window 在用：别的会话留下的登记挪走，window 自己以前被挪走的挪回来。拿着这个面板的锁时才调。 */
  function claim(window) {
    const pane = window.paneId, moves = [];
    const from = { '.review': review(pane)?.from, '.agy-pending': pending(pane)?.from, '': read(pane)?.from };
    for (const part of PARTS) {
      if (!fs.existsSync(file(pane) + part)) continue;
      // 任务移交记录只有欠着时才写着是谁的，没写的跟着同一次交接走
      const owner = part === '.transfer' ? transfer(pane)?.from ?? Object.values(from).find(Boolean)?.sessionId : from[part]?.sessionId;
      if (owner !== window.sessionId) moves.push([file(pane) + part, archived(pane, isId(owner) ? owner : 'unknown', part)]);
    }
    if (moves.length) fs.mkdirSync(archiveRoot, { recursive: true });
    for (const [source, target] of moves) fs.renameSync(source, target);
    for (const part of [...PARTS].reverse()) {
      const kept = archived(pane, window.sessionId, part);
      if (fs.existsSync(kept) && !fs.existsSync(file(pane) + part)) fs.renameSync(kept, file(pane) + part);
    }
    return moves.length;
  }
  function save({ from, to, role, handoff, task, ledgers = [], startedAt = Date.now(), closes = true, acceptance }) {
    if (!valid(from) || !valid(to) || from.tabId !== to.tabId || from.workspaceId !== to.workspaceId ||
        from.paneId === to.paneId || from.sessionId === to.sessionId || from.terminalId === to.terminalId ||
        !['ordinary', 'main', 'child'].includes(role)) throw Error('未核验两端真实身份，不登记续窗');
    publish(file(from.paneId), { version: 1, from, to, role, handoff, task, ledgers, startedAt, closes, acceptance, at: new Date().toISOString() });
    return read(from.paneId);
  }
  function publish(target, data) {
    fs.mkdirSync(root, { recursive: true });
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx' });
      fs.linkSync(temp, target); // publish once, never replace an earlier relationship
    } catch (e) {
      if (e.code === 'EEXIST') throw Error('该旧面板已经有续窗登记，不覆盖');
      throw e;
    } finally { fs.rmSync(temp, { force: true }); }
  }
  // 只有移交记录和补登记新任务会覆盖写。
  function replace(target, data) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx' }); fs.renameSync(temp, target); }
    finally { fs.rmSync(temp, { force: true }); }
  }
  // 继任关系不改，只换接手记下的任务。
  function amend(pane, acceptance) {
    const link = read(pane);
    if (!link) throw Error('没有续窗登记可补');
    replace(file(pane), { ...link, acceptance });
  }
  const pendingFile = pane => file(pane) + '.agy-pending';
  // A delivered prompt is not a completed succession. Legacy readers, health
  // checks and report routing only see a .json link after explicit acceptance.
  const reviewFile = pane => file(pane) + '.review';
  function review(pane) {
    if (!/^w\w+:p\w+$/.test(pane || '')) throw Error('旧面板编号无效');
    try { return JSON.parse(fs.readFileSync(reviewFile(pane),'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  function offer(data) {
    if (read(data.from.paneId)) throw Error('旧面板已有续窗登记');
    publish(reviewFile(data.from.paneId), data);
  }
  // 还没收场的交接：待接请求、没投成的待办，以及已接手但请求还留着的（旧窗没关掉，或收场前断了）。
  // 有一份读坏了：给了 broken 就报给它、接着看别的，没给照抛。
  function open(broken) {
    let names;
    try { names = fs.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const panes = new Set(names.flatMap(name => {
      const hit = /^(.+)\.json\.(?:review|agy-pending)$/.exec(name);
      return hit ? [decodeURIComponent(hit[1])] : [];
    }));
    return [...panes].flatMap(pane => {
      let link, offered, sending;
      try { link = read(pane); offered = review(pane); sending = offered ? null : pending(pane); }
      catch (e) { if (!broken) throw e; broken(pane, e); return []; }
      const request = offered || sending;
      if (!request) return []; // 正好被别的进程收了场
      if (link && !sameWindow(link.from, request.from)) link = null; // 面板号以前的主人留下的
      if (!valid(request.from) || !valid(request.to)) { broken?.(pane, Error('交接记录不完整')); return []; }
      return [{ pane, link, request, state: link ? 'accepted' : offered ? 'offered' : 'sending',
        at: fs.statSync(offered ? reviewFile(pane) : pendingFile(pane), { throwIfNoEntry: false })?.mtimeMs ?? 0 }];
    });
  }
  // 交接有了结局（关掉了、放弃了、断了）：请求和待办都清掉。接了手还欠着没移交的任务记录留着，补完才清；
  // 没接手或接手已撤的，任务本来就还在旧窗名下，欠账一并清掉，不然以后会转给不在了的续窗。
  function settle(pane) {
    for (const target of [reviewFile(pane), pendingFile(pane)]) fs.rmSync(target, { force: true });
    if (!fs.existsSync(file(pane)) || !transfer(pane)?.owed) fs.rmSync(transferFile(pane), { force: true });
  }
  // 撤掉已经登记的接手关系。只在续窗接手后又没了、旧窗要重新交接时用。
  function revoke(pane) {
    fs.rmSync(file(pane), { force: true });
    settle(pane);
  }
  const transferFile = pane => file(pane) + '.transfer';
  const transfer = pane => readTransfer(transferFile(pane));
  function readTransfer(target) {
    try { return JSON.parse(fs.readFileSync(target,'utf8')); }
    catch (e) { if (e.code==='ENOENT') return null; throw e; }
  }
  function saveTransfer(pane,data) {
    replace(transferFile(pane),data);
  }
  // 接手时调度连不上，后台任务还欠着没移交的。broken 同 open
  function owed(broken) {
    let names;
    try { names = fs.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const files = names.filter(name => name.endsWith('.json.transfer')).map(name => [decodeURIComponent(name.slice(0, -'.json.transfer'.length)), path.join(root, name)])
      .concat(archivedNames('.transfer').map(name => [archivedPane(name), path.join(archiveRoot, name)]));
    return files.flatMap(([pane, target]) => {
      let record;
      try { record = readTransfer(target); } catch (e) { if (!broken) throw e; broken(pane, e); return []; }
      return record?.owed ? [{ pane, ...record }] : [];
    });
  }
  /** 欠账补完了。from 是欠账那个旧窗的会话：面板号已经归别人用的，清挪走的那份。 */
  function clearTransfer(pane, from) {
    const current = transfer(pane);
    if (current && (from === undefined || current.from === from)) return fs.rmSync(transferFile(pane), { force: true });
    if (from !== undefined && isId(from)) fs.rmSync(archived(pane, from, '.transfer'), { force: true });
  }
  function pending(pane) {
    try { return JSON.parse(fs.readFileSync(pendingFile(pane), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  function savePending({ from, to, handoff, name, text, startedAt, review }) {
    publish(pendingFile(from.paneId), { from, to, handoff, name, text, startedAt, review });
  }
  function clearPending(pane) {
    fs.rmSync(pendingFile(pane), { force: true });
  }
  // 等人点提示时发起命令可能被工具超时打断，锁会留下；记着的进程不在了就收回。
  const LOCK_MS = 60 * 60_000; // 一次交接用不了这么久，再久就是进程号被别的程序用了
  const holderGone = target => {
    try {
      if (Date.now() - fs.statSync(target).mtimeMs > LOCK_MS) return true;
      const pid = Number(fs.readFileSync(target, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return false;
    } catch (e) { return e.code === 'ESRCH'; }
  };
  function lock(pane) {
    const target = file(pane) + '.lock';
    fs.mkdirSync(root, { recursive: true });
    let fd;
    if (holderGone(target)) fs.rmSync(target, { force: true });
    try { fd = fs.openSync(target, 'wx'); }
    catch (e) { if (e.code === 'EEXIST') throw Object.assign(Error('当前旧窗已有交接操作锁，未提交'),{code:'handoff_locked'}); throw e; }
    try { fs.writeFileSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
    return () => fs.rmSync(target, { force: true });
  }
  function find(id) {
    if (!isId(id)) throw Error('需提供 pane ID、terminal ID 或原生会话 ID，不能按名字查');
    let files;
    try { files = fs.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return files.filter(f => f.endsWith('.json')).map(f => read(decodeURIComponent(f.slice(0, -5))))
      .concat(archivedNames('').map(f => readLink(archivedPane(f), path.join(archiveRoot, f))))
      .filter(link => link && [link.from, link.to].some(w => [w.paneId, w.terminalId, w.sessionId].includes(id)));
  }
  function follow(from, probe) {
    let current = from;
    const seen = new Set();
    while (valid(current)) {
      const seat = current.paneId + '/' + current.sessionId; // 面板号会换主人，同一个号隔一代再出现不是循环
      if (seen.has(seat)) throw Error('续窗登记存在循环');
      seen.add(seat);
      const link = linkOf(current);
      if (!link?.closes || probe(current) !== 'gone') break;
      current = link.to;
    }
    return current;
  }
  // 自动交接分出来的面板按旧窗记一串。交接失败留下的空窗由最后接手成功的续窗按这份清单收。
  // 目录名带着当时的终端号，但只按会话找：Herdr 重启后终端号会变，会话不变。
  const splitRoot = path.join(root, 'splits');
  const splitName = entry => encodeURIComponent(entry.paneId + '@' + entry.terminalId) + '.json';
  function splitDirs(sessionId) {
    let names;
    try { names = fs.readdirSync(splitRoot); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.map(name => ({ dir: path.join(splitRoot, name), owner: decodeURIComponent(name) }))
      .map(({ dir, owner }) => ({ dir, sessionId: owner.slice(0, owner.indexOf('@')), terminalId: owner.slice(owner.indexOf('@') + 1) }))
      .filter(item => item.sessionId && (sessionId === undefined || item.sessionId === sessionId));
  }
  const splitFile = (from, entry) => path.join(splitDirs(from.sessionId).map(item => item.dir).find(dir => fs.existsSync(path.join(dir, splitName(entry)))) ??
    path.join(splitRoot, encodeURIComponent(from.sessionId + '@' + from.terminalId)), splitName(entry));
  function readSplits(item) {
    let names;
    try { names = fs.readdirSync(item.dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    // fromTerminal：分屏那会儿旧窗的终端号
    return names.filter(f => f.endsWith('.json')).flatMap(f => {
      try { return [{ ...JSON.parse(fs.readFileSync(path.join(item.dir, f), 'utf8')), fromTerminal: item.terminalId }]; }
      catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    });
  }
  // extra 记下用什么开的（账号、模型、目录、首句投没投），接着用这个窗补投时靠它。
  function recordSplit(from, pane, extra = {}) {
    const sessionId = reportedSessionId(pane);
    const entry = { paneId: pane.pane_id, tabId: pane.tab_id, workspaceId: pane.workspace_id,
      terminalId: pane.terminal_id, ...(sessionId && { sessionId }), at: Date.now(), ...extra };
    updateSplit(from, entry);
    return entry;
  }
  function updateSplit(from, { fromTerminal, ...entry }) {
    replace(splitFile(from, entry), entry);
  }
  const splits = from => splitDirs(from.sessionId).flatMap(readSplits);
  /** 所有旧窗分出来的面板，定期清理用。 */
  const allSplits = () => splitDirs().flatMap(item => readSplits(item).map(entry => ({ from: { sessionId: item.sessionId, terminalId: item.terminalId }, entry })));
  function dropSplit(from, entry) {
    const target = splitFile(from, entry);
    fs.rmSync(target, { force: true });
    try { fs.rmdirSync(path.dirname(target)); } catch { /* 里面还有别的 */ }
  }
  const locked = pane => fs.existsSync(file(pane) + '.lock') && !holderGone(file(pane) + '.lock');
  const busy = pane => locked(pane) || fs.existsSync(pendingFile(pane)) ||
    (fs.existsSync(reviewFile(pane)) && !fs.existsSync(file(pane)));
  return { root, claim, save, amend, read, linkOf, find, follow, pending, savePending, clearPending, lock, locked, busy, review, offer, open, settle, revoke,
    transfer, saveTransfer, clearTransfer, owed, recordSplit, updateSplit, splits, allSplits, dropSplit };
}
