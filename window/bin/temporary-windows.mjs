// 主窗为自己测试开的临时窗口。开窗时按面板记一条；没有记录的一律不算临时，旧窗口不受影响。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HANDOFF_ROOT, sameWindow } from './window-identity.mjs';

export function createTemporaryWindows(root = path.join(HANDOFF_ROOT, '.temporary-windows')) {
  const file = (pane) => path.join(root, encodeURIComponent(pane) + '.json');
  function read(pane) {
    try {
      const record = JSON.parse(fs.readFileSync(file(pane), 'utf8'));
      return record?.version === 1 && record.window?.paneId === pane ? record : null;
    } catch (e) {
      // 读不懂就当不是临时的，回到要用户开口的老规矩
      if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
      throw e;
    }
  }
  function publish(record) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file(record.window.paneId) + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, file(record.window.paneId));
  }
  function write({ window, owner, task }) {
    if (!sameWindow(window, window) || !sameWindow(owner, owner) || sameWindow(owner, window))
      throw new Error('拒绝登记身份不全的临时窗口');
    publish({ version: 1, window, owner, task, at: Date.now() });
  }
  function markClosed(pane) {
    const record = read(pane);
    if (record) publish({ ...record, closedAt: Date.now() });
  }
  /** 所有登记，定期清理用。 */
  function list() {
    let names;
    try { names = fs.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.filter((name) => name.endsWith('.json')).flatMap((name) => read(decodeURIComponent(name.slice(0, -5))) ?? []);
  }
  const remove = (pane) => fs.rmSync(file(pane), { force: true });
  // 登记缺失时（开窗中途失败的旧记录）凭启动状态认：面板、标签、工作区、客户端都得和开窗时一样；
  // 记下过会话的按会话认（Herdr 重启后终端号会变），没记下的看终端号。
  // 开窗的是不是本窗，由调用方照常核对。要扫交接目录，只在用户侧关窗时用，巡查不走这里。
  function fromLaunch(window) {
    if (!window?.client || !window.terminalId || !window.workspaceId || !window.tabId || !window.paneId) return null;
    if (window.sessionId && !sameWindow(window, window)) return null;
    const home = path.dirname(root);
    const dirs = (dir) => {
      try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)); }
      catch { return []; }
    };
    for (const folder of dirs(home).flatMap(dirs)) {
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(folder, '启动状态.json'), 'utf8')); }
      catch { continue; }
      const a = j?.anchor;
      if (j?.temporary !== true || j.independent !== true || !a || !sameWindow(j.parent, j.parent)) continue;
      if (['paneId', 'tabId', 'workspaceId'].some((key) => a[key] !== window[key])) continue;
      if (!window.sessionId && (j.child || a.sessionId || read(window.paneId))) continue;
      if (String(j.who).match(/^[a-z]+/)?.[0] !== window.client || !(j.child ? sameWindow(j.child, window) : a.terminalId === window.terminalId)) continue;
      return { version: 1, window, owner: j.parent, task: j.task };
    }
    return null;
  }
  return { read, write, markClosed, fromLaunch, list, remove };
}

// 临时窗口自己交接出的续窗照样算，主窗和任务跟着走。只认程序核过两端身份的交接：接手登记；
// 或首句已经投出、没接成而旧窗确定没了（分屏记录里留着那份请求）。
function predecessor(links, window, gone) {
  const taken = links.find(window.sessionId).find((link) => link.closes && sameWindow(link.to, window));
  if (taken) return taken.from;
  return links.allSplits().find(({ entry }) => entry.sent && !entry.withdrawn && sameWindow(entry.review?.to, window) && gone(entry.review.from))
    ?.entry.review.from ?? null;
}
/** window 是续窗、往回找得到临时窗口的，给它补上登记并返回；找不到或记录读不了返回 null，按普通窗口算。gone(w)：w 确定没了。 */
export function inheritTemporary(temporary, links, window, gone = () => false) {
  try {
    const seen = new Set();
    for (let current = window; current && !seen.has(current.sessionId);) {
      seen.add(current.sessionId);
      const from = predecessor(links, current, gone);
      if (!from) return null;
      const saved = temporary.read(from.paneId);
      const found = saved && stillTemporary(saved, from) ? saved : temporary.fromLaunch(from);
      if (found) {
        const record = { window, owner: found.owner, task: found.task };
        temporary.write(record);
        return record;
      }
      current = from;
    }
  } catch { /* 认不准就回到要用户开口 */ }
  return null;
}

// 会话和标签都得和开窗时一样。终端号不看：Herdr 重启后同一个会话会换终端号
export const stillTemporary = (record, window) => sameWindow(record?.window, window) &&
  record.window.tabId === window.tabId;
