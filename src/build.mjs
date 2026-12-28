// 这份程序是哪一版。装好的凭安装记录 install.json 认；直接在仓库里跑没有记录，就是 null。
// 常驻的进程启动时记下自己这一版，之后换了文件也还是它启动时的那个。
import fs from 'node:fs';
import path from 'node:path';
import { INSTALL } from './channel.mjs';

export const RECORD = 'install.json';

export function readRecord(dir = INSTALL) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, RECORD), 'utf8'));
    return record && typeof record.commit === 'string' && record.files ? record : null;
  } catch { return null; }
}

/** 同一版的记号：版本号加提交号。 */
export const buildId = (record) => (record ? `${record.version ?? '0'}@${record.commit}` : null);
/** 给人看的版本。用新办法装的有版本号，更早的只有提交号。 */
export const buildName = (record) => (record?.version ? `${record.version}（${record.commit.slice(0, 7)}）` : record?.commit?.slice(0, 7) ?? '没有安装记录');
/** 这一版是什么时候换上去的（毫秒）。在它之前启动的进程，内存里是旧程序。 */
export const activeSince = (record) => Date.parse(record?.activatedAt ?? record?.installedAt ?? '') || 0;

const record = readRecord();
export const BUILD = record && { id: buildId(record), version: record.version ?? null, commit: record.commit };
