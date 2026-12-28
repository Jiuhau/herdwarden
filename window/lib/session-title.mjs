// 客户端自己记的会话标题，给巡查起名用。
//   sessionTitle({ client, sessionId, home, file }) → { given, generated }
//     given     用户或 AI 起过的名字，原样用，不再改
//     generated 客户端自己生成的标题，拼上项目名当正式名
// 四家的来源：
//   claude  会话记录里的 custom-title（起过的）和 ai-title（生成的）；sessions\<进程号>.json 里的 name 看 nameSource
//   codex   session_index.jsonl 的 thread_name。起过的和生成的记在同一处，带「·」的按起过的算
//   kimi    state.json 的 title：titleKind 是 custom 的算起过的，generated 的算生成的；replaceable 只是首句截断，不用
//   agy     annotations\<会话>.pbtxt 的 title。同样分不开，带「·」的按起过的算
// 读不到就当没有，不抛错。标题只用来起名，不进任何记录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentOf } from '../../src/agents/index.mjs';
import { normalizeWindowName } from '../bin/window-naming.mjs';

const WHOLE = 32 * 1024 * 1024, PART = 4 * 1024 * 1024;
const NONE = { given: null, generated: null };
// 开窗时那一轮只做命名或回 READY，客户端给它生成的标题不代表这个窗口在做什么
const BOOTSTRAP = /启动命名|设置窗口名|设置命名|仅回复\s*READY|^READY$/i;
const NAME_MAX = 60;

const text = (value) => (typeof value === 'string' && value.trim() ? value : null);

function lines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const read = (offset, length) => { const buf = Buffer.alloc(length); fs.readSync(fd, buf, 0, length, offset); return buf.toString('utf8').split('\n'); };
    if (size <= WHOLE) return read(0, size);
    return [...read(0, PART), ...read(size - PART, PART)]; // 截断的半行解析不过，自然跳过
  } finally { fs.closeSync(fd); }
}

// 每家从哪读写在适配器里（window.naming.titles）
const bySeparator = (title) => (title?.includes('·') ? { given: title, generated: null } : { given: null, generated: title });

export function sessionTitle({ client, ...where }) {
  try {
    const found = agentOf(client).window?.naming?.titles({ ...where, lines, text, bySeparator }) ?? NONE;
    return { ...found, generated: found.generated && !BOOTSTRAP.test(found.generated) ? found.generated : null };
  } catch { return NONE; }
}

// 工作目录对应哪个项目：项目根目录下看第一层；别处看目录名，工作树算它所在的项目。
// 用户目录和盘根目录说明不了在做什么，返回 null。
export function projectOf(cwd, { projects, home = os.homedir() } = {}) {
  const full = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const same = (a) => full.toLowerCase() === String(a || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!full || /^[a-z]:$/i.test(full) || same(home) || same(projects)) return null;
  const root = projects ? String(projects).replace(/\\/g, '/').replace(/\/+$/, '') + '/' : null;
  if (root && full.toLowerCase().startsWith(root.toLowerCase())) return full.slice(root.length).split('/')[0];
  return path.posix.basename(full.split('/.worktrees/')[0]) || null;
}

/** 生成的标题拼成「项目·标题」。自带「·」的不再加项目名。拼不出合规的名字返回 null。 */
export function titledName(cwd, title, places) {
  const clean = String(title ?? '').replace(/[\x00-\x1f\x7f<>＜＞]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^-+\s*/, '');
  if (!clean) return null;
  const project = clean.includes('·') ? null : projectOf(cwd, places);
  const chars = [...(project ? `${project}·${clean}` : clean)];
  while (chars.join('').length > NAME_MAX) chars.pop();
  return normalizeWindowName(chars.join(''));
}
