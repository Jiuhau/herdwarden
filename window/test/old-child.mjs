// 造旧子窗派活留下的登记：现在不再有代码写它，但关窗、接管、取件要认得。测试用。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const hash = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const folder = (root, task) => path.join(root, hash(process.platform === 'win32' ? path.normalize(task).toLowerCase() : path.normalize(task)));
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value) + '\n', { flag: 'wx' }); };
const plain = ({ paneId, tabId, workspaceId, terminalId, client, sessionId }) => ({ paneId, tabId, workspaceId, terminalId, client, sessionId });

/** 主窗派给子窗的一项任务。 */
export function oldTask(root, task, owner, ledger) {
  write(path.join(folder(root, task), 'binding.json'), { version: 1, task: path.resolve(task), owner, ledger: path.resolve(ledger), at: Date.now() });
}
/** 子窗交的一份回报；notice 是工具代发的通知（消息没送到、窗口被手动关掉）。返回 { record }。 */
export function oldReport(root, task, { child, from = 'fixture', file = path.join(path.dirname(task), '回报.md'), summary = 'done', disposition = 'done', body = 'report', notice = false, at = Date.now(), ...rest }) {
  const dir = folder(root, task), kind = notice ? 'notices' : 'records';
  const record = { id: hash(kind, task, summary, body, at, fs.existsSync(path.join(dir, kind)) ? fs.readdirSync(path.join(dir, kind)).length : 0),
    task: path.resolve(task), child: plain(child), at, from, file, summary, disposition, bodyUtf8: body, ...(notice ? { notice: true } : {}), ...rest };
  write(path.join(dir, kind, record.id + '.json'), record);
  return { record };
}
