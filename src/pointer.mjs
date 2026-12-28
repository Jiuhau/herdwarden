// 管家的位置记录：{ "version", "install": "<安装目录>", "home": "<数据目录>", "clients": { "kimi": true } }。
// clients 是按客户端的开关，只有写成 true 才算开，默认谁都不开。
// 固定放在 %LOCALAPPDATA%\Herdwarden\location.json，不随安装目录和数据目录搬家。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentList } from './agents/index.mjs';
import { realFile, replaceFile } from './files.mjs';

export { realFile, replaceFile } from './files.mjs';

/** 固定目录：位置记录和中控台接口的令牌都在这里。 */
export const FIXED_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Herdwarden');
export const POINTER = path.join(FIXED_DIR, 'location.json');
/** 启动入口已经读这个开关的客户端。 */
export const CLIENTS = agentList.filter((a) => a.entrySwitch).map((a) => a.id);

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const fixedIn = (user) => path.join(user, 'AppData', 'Local', 'Herdwarden');

/** 用户目录和本地数据目录只指走了一个时，说清差哪个；都没动或都指走了返回 null。 */
export function halfMoved(user = os.userInfo().homedir) {
  const home = !same(os.homedir(), user), local = !same(FIXED_DIR, fixedIn(user));
  if (home === local) return null;
  return home ? { missing: 'LOCALAPPDATA', say: `用户目录指到了 ${os.homedir()}，本地数据目录却还是真实的 ${path.dirname(FIXED_DIR)}，会动到真的那份安装。把 LOCALAPPDATA 也指过去` }
    : { missing: 'USERPROFILE', say: `本地数据目录指到了 ${path.dirname(FIXED_DIR)}，用户目录却还是真实的 ${user}，会改到真的 AI 配置。把 USERPROFILE 也指过去` };
}

export function readPointer(file = POINTER) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

export function writePointer(file, data) {
  replaceFile(file, JSON.stringify(data, null, 2) + '\n');
}

/** 去掉安装位置和开关。链接是用户建的，只写空内容。 */
export function dropPointer(file, keep = {}) {
  if (!fs.existsSync(file)) return;
  if (Object.keys(keep).length || realFile(file) !== file) writePointer(file, keep);
  else fs.rmSync(file, { force: true });
}
