// 每行一条 JSON。写不进日志不影响转发。超过 5 MB 换一次文件，只留上一份。
import fs from 'node:fs';
import path from 'node:path';

export function fileLog(file, limit = 5 * 1024 * 1024) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  return (entry) => {
    try {
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > limit) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
    } catch { }
  };
}
