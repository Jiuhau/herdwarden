// Read-only: the shared window relationship snapshot, plus which AI session and account each window holds and what it said last.
// Background tasks are filed under a session, so the console needs both to line them up.
import { pathToFileURL } from 'node:url';
import { lastReply, sessionModel } from './window-last.mjs';
import { fromManager, managerDir, sharedFile } from '../app/settings.mjs';

const canonicalOf = (client, registry) =>
  (registry?.clients || []).find((c) => c && (c.id === client || c.capabilities?.aliases?.includes(client)))?.id ?? client;

const effortsOf = (kind, registry) =>
  (registry?.clients || []).find((c) => c && c.id === kind)?.capabilities?.efforts ?? null;

/**
 * 识别一个窗口属于总登记里的哪个账号：
 * 1. 先按总登记中该客户端各账号的 home 目录布局查会话文件落在哪一个账号下
 *    （Claude 在 <home>/projects/...、Codex 在 <home>/sessions、agy 在 <home>/antigravity-cli、Kimi 在 <home>/sessions）。
 * 2. 若查不到会话文件（如窗口刚打开尚未落盘或暂无会话号），且该客户端在总登记里只有一个账号，则直接归该账号。
 * 3. 若同一客户端有多个账号却无法定位唯一会话归属，或客户端不在总登记中，不猜测，返回 account: null（前端归「未知账号」）。
 */
export function resolveWindowAccount(client, session, registry, { findOwner, canonical } = {}) {
  if (!registry || !client) return { account: null, file: null };
  const kind = canonical ? canonical(client, registry) : canonicalOf(client, registry);
  const candidates = (registry.accounts || []).filter((a) => a && a.client === kind);
  let owner = null;
  if (session && findOwner) {
    try {
      owner = findOwner(kind, session, { registry });
    } catch {
      owner = null;
    }
  }
  if (owner?.account) return { account: owner.account, file: owner.file ?? null, home: owner.home ?? null };
  if (candidates.length === 1) return { account: candidates[0].id, file: null };
  return { account: null, file: null };
}

export function registryAccountsSummary(registry) {
  if (!registry || !Array.isArray(registry.accounts)) return [];
  return registry.accounts
    .filter((a) => a && typeof a.id === 'string' && a.id)
    .map((a) => ({
      id: a.id,
      client: a.client || '',
      command: a.command || a.label || a.id,
      label: a.label || a.id,
    }));
}

export function enrichItems(items, sessions, registry, { findOwner, canonical, readLast = lastReply, readModel = sessionModel, readUsage = null } = {}) {
  return items.map((item) => {
    const session = sessions.get(item.id) ?? null;
    const { account, file, home } = resolveWindowAccount(item.client, session, registry, { findOwner, canonical });
    let last = null;
    let info = null;
    let context = null;
    if (file) {
      const kind = canonical ? canonical(item.client, registry) : canonicalOf(item.client, registry);
      try { last = readLast(kind, file); } catch { last = null; }
      try { info = readModel(kind, file, { efforts: effortsOf(kind, registry) }); } catch { info = null; }
      // 上下文现在多大，和巡查提醒交接用同一套读法；读不到就不写
      try { context = readUsage?.({ client: kind, home, sessionId: session })?.used ?? null; } catch { context = null; }
    }
    const model = info?.model ?? item.model ?? null;
    const effort = info?.effort ?? item.effort ?? null;
    return { ...item, session, account, last, model, effort, context };
  });
}

if (import.meta.main) {
  const manager = managerDir();
  const { agents } = (await fromManager(manager, 'src/config.mjs')).places();
  const shared = (file) => import(pathToFileURL(sharedFile(agents, manager, file)).href);
  const [{ snapshot, publishSnapshot }, { runtimeHerdr }, { paneIdentity }, { sessionOwner, sessionFiles, canonicalClient, loadRegistry }] = await Promise.all([
    shared('mcp/window-dispatch/window-map.mjs'), shared('hooks/dispatch-reports.mjs'), shared('bin/window-identity.mjs'), shared('bin/agents-registry.mjs')]);
  const data = await snapshot();
  // Persist the shared activity sample before optional session enrichment.
  // If enrichment times out, the panel's cache fallback and the HTML page
  // can still show this fresh sample.
  try { publishSnapshot(data); } catch { /* live data remains available */ }
  let sessions = new Map();
  try {
    sessions = new Map(runtimeHerdr()('pane', 'list').result.panes.map((p) => [p.pane_id, paneIdentity(p)?.sessionId ?? null]));
  } catch { /* windows still show, only without their background tasks */ }
  let registry = null;
  try { registry = loadRegistry().data; } catch { /* windows still show, only without their last words */ }
  let recordUsage = null;
  try { ({ recordUsage } = await fromManager(manager, 'scheduler/lib/context.mjs')); } catch { /* 读不到用量，其余照常 */ }
  const readUsage = recordUsage && ((ask) => recordUsage({ ...ask, registry: { sessionFiles } }));
  console.log(JSON.stringify({
    ...data,
    accounts: registryAccountsSummary(registry),
    items: enrichItems(data.items, sessions, registry, { findOwner: sessionOwner, canonical: canonicalClient, readUsage }),
  }));
}
