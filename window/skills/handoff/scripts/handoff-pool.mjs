import { spawnSync } from 'node:child_process';
import { agentOf, unsupported } from '../../../../src/agents/index.mjs';
import { accountsOf, clientOf, defaultAccount, dispatchClients, manualOnly, rotationHeld } from '../../../bin/agents-registry.mjs';
import { quotaCommand } from '../../../lib/settings.mjs';

export const HANDOFF_CATEGORIES = new Set(['dev', 'docs', 'reverse', 'ui', 'memory', 'emulator', 'general']);
const exhaustedReasons = new Set(['5 小时额度耗尽', '周额度耗尽', '月度额度耗尽']);

export const HANDOFF_KINDS = dispatchClients();

// targetKind：用户本次点名要换到的客户端。只查该客户端账号的额度，不可用就停，不改选别家。
// targetAccount：用户点名要换到的账号，同样只查它，不可用就停。停用的号不接。
export function selectHandoffAccount(sourceKind, category, { sourceAccount, targetKind, targetAccount, run = spawnSync } = {}) {
  if (!HANDOFF_CATEGORIES.has(category) || !sourceKind || !HANDOFF_KINDS.includes(sourceKind)) throw Error('交接源或号池类别无效');
  if (targetKind && !HANDOFF_KINDS.includes(targetKind)) throw Error(`指定的客户端无效：${targetKind}（可选 ${HANDOFF_KINDS.join('/')}）`);
  const kindNow = targetKind || (targetAccount && clientOf(targetAccount)) || sourceKind;
  const able = kind => Boolean(agentOf(kind).window?.handoff);
  for (const kind of [sourceKind, kindNow]) if (!able(kind)) throw Error(unsupported(kind, '自动交接') + '，保留旧窗');
  if (targetAccount && !accountsOf(kindNow).some(a => a.id === targetAccount && a.dispatch !== 'off')) throw Error(`指定的账号 ${targetAccount} 不在总登记的 ${kindNow} 账号里，或已停用，未交接，旧窗保留`);
  // 续窗沿用原账号。同家有多个号又认不出本窗是哪个时停下，不落回默认号；换客户端才用那家的默认号。
  // 续自己的窗用原账号，不看派活权限：「停用」只是不给它派新活，本窗续窗照常（2026-12-19：有账号被设成停用后，
  // 跑在它上面的窗口自动交接一直被「账号无法与号池核对」拦下）。换客户端才排除停用的号。
  const sameKind = kindNow === sourceKind;
  const ids = accountsOf(kindNow).filter(a => sameKind || a.dispatch !== 'off').map(a => a.id);
  const id = targetAccount || (sameKind ? sourceAccount || (ids.length === 1 ? ids[0] : null) : defaultAccount(kindNow));
  if (!ids.includes(id)) throw Error(targetKind ? `指定的 ${targetKind} 账号无法与号池核对，保留旧窗` : '当前窗口账号无法与号池核对，保留旧窗');
  const query = (...args) => run(...quotaCommand(args), {
    encoding: 'utf8', windowsHide: true, timeout: 25000, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
  });
  const readQuota = (...args) => {
    const quota = query('quota', '--json', ...args);
    if (quota.status !== 0) throw Error('号池额度查询失败，保留旧窗，不另选账号');
    let rows;
    try { rows = JSON.parse(quota.stdout); } catch { throw Error('号池额度响应无法读取，保留旧窗'); }
    const matches = Array.isArray(rows) ? rows.filter(row => row?.id === id && row.tool === kindNow) : [];
    if (matches.length !== 1 || typeof matches[0].available !== 'boolean') throw Error('号池未返回可信的当前账号额度，保留旧窗');
    return matches[0];
  };
  const known = row => [row.fiveHour, row.weekly].some(window => ['known', 'unlimited'].includes(window?.status));
  let current = readQuota();
  // A new agy login can leave an unknown on-disk snapshot until the cache
  // ages out. Refresh once; do not override a disabled account or line lock.
  if (agentOf(kindNow).window?.handoff?.refreshesQuota && current.available && !known(current)) current = readQuota('--fresh');
  if (current.available) {
    if (!known(current)) {
      throw Error('当前账号额度未知，保留旧窗，不另选账号');
    }
    return { kind: kindNow, id };
  }
  if (targetKind || targetAccount) throw Error(`指定的 ${kindNow}（${id}）当前不可用（${current.reason || '原因未知'}），未交接，旧窗保留`);
  if (!exhaustedReasons.has(current.reason)) {
    throw Error(`当前账号不可用（${current.reason || '原因未知'}），保留旧窗，不另选账号`);
  }
  const result = query('pick', '--category', category, '--json');
  let p;
  try { p = JSON.parse(result.stdout); } catch { throw Error('号池候补查询失败，保留旧窗'); }
  if (result.status === 1 && p?.selected === null && Array.isArray(p.alternatives) && !p.alternatives.length) {
    throw Error('当前账号额度耗尽，号池没有其他可用候选，保留旧窗');
  }
  if (result.status !== 0 || !Array.isArray(p?.alternatives)) throw Error('号池候补查询失败，保留旧窗');
  // 没同意多账号的那家不自动换到它的另一个号
  const held = rotationHeld(kindNow);
  for (const item of [p.selected, ...p.alternatives]) {
    const kind = clientOf(item?.id);
    if (kind && able(kind) && item.id !== id && !(held && kind === kindNow) && !manualOnly(item.id)) return { kind, id: item.id };
  }
  throw Error('当前账号额度耗尽，号池没有其他可用候选，保留旧窗');
}
