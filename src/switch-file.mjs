// 调度数据目录里的 switches.json：运行中随时能改的开关，和「多个同家账号」的同意记录。
// 不进管家配置：旧代码读到不认识的配置项会报错，这份文件里不认识的键旧代码会忽略，写的时候也原样留着。
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';

export const switchFile = (data = loadConfig().scheduler.data) => path.join(data, 'switches.json');

export function readSwitches(data) {
  try {
    const value = JSON.parse(fs.readFileSync(switchFile(data), 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

/** change 收现在的内容，返回新的内容。 */
export function writeSwitches(change, data) {
  const file = switchFile(data), tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(change(readSwitches(data)), null, 2));
  fs.renameSync(tmp, file);
}
