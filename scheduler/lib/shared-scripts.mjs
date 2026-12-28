// 窗口管理那边的脚本，和调度装在一起，用同一份。
import path from 'node:path';

const BUNDLED = path.join(import.meta.dirname, '..', '..', 'window');

export const sharedScript = (name) => path.join(BUNDLED, name);
