// 巡查读会话记录：这个会话最后一件事是什么——正常做完、被停下、掉线、额度用完，还是又开了新一轮。
// 每一行怎么认写在各家适配器里（window.last；看库的写 window.lastEvent），这里只管从尾部往回找。只取记录类型、时间和错误类型，不带出任何正文。
//
//   lastEvent(client, sessionId, file) → { kind, id?, at?, resetsAt?, code? }
//     kind：quota | transport | done | stopped | progress | unknown（读不懂，什么都不做）
import fs from 'node:fs';
import { agentOf } from '../../src/agents/index.mjs';
import { UNKNOWN } from '../../src/agents/common.mjs';

const TAIL_BYTES = 4 * 1024 * 1024;

function fromLog(last, client, sessionId, file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, n = Math.min(size, TAIL_BYTES), buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    let lines = buf.toString('utf8').split('\n');
    if (lines.pop() !== '') return UNKNOWN; // 最后一行还没写完，下次再看
    if (n < size) lines.shift();
    const child = { client, sessionId };
    // 和认「上一轮结束没有」同一个看法：尾部的本地命令、压缩留下的行不算又开了新一轮
    lines = agentOf(client).window.trim?.(child, lines) ?? lines;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch { return UNKNOWN; }
      const found = last(child, row);
      if (found) return found;
    }
    return UNKNOWN;
  } finally { fs.closeSync(fd); }
}

export function lastEvent(client, sessionId, file) {
  try {
    const own = agentOf(client).window;
    if (own?.lastEvent) return own.lastEvent(sessionId, file);
    return own?.last ? fromLog(own.last, client, sessionId, file) : UNKNOWN;
  } catch { return UNKNOWN; }
}
