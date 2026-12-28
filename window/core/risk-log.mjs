// 关窗时向用户报过哪些风险。用户看过之后再确认，才能带着风险关；AI 重复检查不刷新时间，确认就不会作废。
// 记的是哪个会话、对哪个窗口、每一类风险第一次报出来的时间。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { HANDOFF_ROOT } from '../bin/window-identity.mjs';
import { SETTINGS } from '../lib/settings.mjs';

const AUDIT_BYTES = 1024 * 1024;

export function createRiskLog({ root = path.join(HANDOFF_ROOT, '.window-close'), now = Date.now, keepMs = SETTINGS.riskMinutes * 60_000, auditBytes = AUDIT_BYTES } = {}) {
  const dir = path.join(root, 'reported'), auditFile = path.join(root, 'audit.jsonl');
  const file = (by, w) => path.join(dir, createHash('sha256')
    .update(JSON.stringify([by.sessionId, w.paneId, w.workspaceId, w.sessionId || w.terminalId])).digest('hex') + '.json');
  const read = target => {
    // 过期的不算：隔了这么久，用户当时看过的不是现在这回事
    try { return Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(target, 'utf8')).kinds ?? {}).filter(([, at]) => now() - at <= keepMs)); }
    catch (e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return {}; throw e; }
  };
  function sweep() {
    for (const name of fs.readdirSync(dir)) {
      const old = path.join(dir, name);
      try { if (now() - fs.statSync(old).mtimeMs > keepMs) fs.rmSync(old, { force: true }); } catch { /* 别的进程在动它 */ }
    }
  }
  return {
    /** 报过的类别和各自第一次报的时间。前任窗口报过的也算。 */
    reported(windows, target) {
      const kinds = {};
      for (const by of windows) for (const [kind, at] of Object.entries(read(file(by, target)))) kinds[kind] = Math.min(at, kinds[kind] ?? Infinity);
      return kinds;
    },
    /** 记下这次报的类别，已经记过的不动。 */
    report(by, target, kinds) {
      const target_ = file(by, target), seen = read(target_), fresh = kinds.filter(kind => !Object.hasOwn(seen, kind));
      if (!fresh.length) return;
      fs.mkdirSync(dir, { recursive: true });
      const at = now(), tmp = target_ + '.' + randomUUID() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ kinds: { ...seen, ...Object.fromEntries(fresh.map(kind => [kind, at])) } }) + '\n', { flag: 'wx' });
      fs.renameSync(tmp, target_);
      sweep();
    },
    /**
     * 用户确认后带着风险发过关闭命令的，留一条底，result 是核实到的结果。
     * 不记窗口名和原话（日志不记正文、标题）：said 是那句话在哪个会话记录的哪一行、什么时间，要看原话去那里查。
     * 满 1MB 换新文件，上一份留作 audit.old.jsonl。
     */
    audit(entry) {
      fs.mkdirSync(root, { recursive: true });
      try { if (fs.statSync(auditFile).size >= auditBytes) fs.renameSync(auditFile, path.join(root, 'audit.old.jsonl')); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      fs.appendFileSync(auditFile, JSON.stringify({ at: new Date(now()).toISOString(), ...entry }) + '\n');
    },
    auditFile,
  };
}

/** 审计里记的内容：谁、对哪个窗口、哪几类风险、用户哪句话。 */
export const auditEntry = (by, w, kinds, message) => ({ by: by.sessionId, by_pane: by.paneId, pane: w.paneId, session: w.sessionId ?? null, kinds,
  said: { session: message.session ?? by.sessionId, ref: message.ref ?? null, at: Number.isFinite(message.at) ? new Date(message.at).toISOString() : null } });
/** 确认过风险以后，结果怎么告诉用户。 */
export const forcedText = (state, names) => ({ closed: '按你的确认关掉了还有风险的窗口：', replaced: '按你的确认发了关闭命令，但面板里已经是别的窗口，原窗口没核实到退出：',
  unverified: '按你的确认发了关闭命令，但没核实到窗口退出，去看一眼：' })[state] + names.join('、');

/**
 * 带着风险能不能关。message 是用户确认的那句话。
 * 返回 null 可以关，否则返回原因：fresh 有没报过的类别；early 那句话早于风险汇报。
 */
export function acknowledged(kinds, reported, message, coversRisk) {
  if (kinds.some(kind => !Object.hasOwn(reported, kind))) return 'fresh';
  return coversRisk || kinds.every(kind => message.at > reported[kind]) ? null : 'early';
}
