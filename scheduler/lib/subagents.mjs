// 任务开的原生子代理还有没有在跑。只读各家自己记下的东西，不写、不问 AI。
// 返回 { running: [{ id, at }], parentAt }，at 是子代理最后一次动静，parentAt 是主会话记录最后一次写入
// （只有自己管记录的几家给）；读不到返回 null，不当作「没有」也不当作「有」。
// since 是本轮开跑时间：更早就不动的记录是上一轮残留，不算。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { agentOf } from '../../src/agents/index.mjs';

// 引擎给每个子代理记一条带状态的说明。执行后台不转发这条轨道，只读打开它自己的库。
function engine({ settings, agentId, since }) {
  const file = path.join(settings.paseoHome, 'paseo.db');
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    const last = db.prepare("SELECT json_extract(row,'$.timestamp') at FROM timeline_rows WHERE scope_id=? ORDER BY seq_start DESC LIMIT 1");
    const running = [];
    for (const r of db.prepare('SELECT id,descriptor FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NOT NULL AND child_retired=0 AND descriptor IS NOT NULL').all(agentId)) {
      const d = JSON.parse(r.descriptor), updated = Date.parse(d.updatedAt);
      if (d.status === 'running' && updated >= since) running.push({ id: d.id, at: Math.max(updated, Date.parse(last.get(r.id)?.at) || 0) });
    }
    return { running };
  } finally { db.close(); }
}

/** 别家自己管记录，怎么读写在各自适配器里（background.subagents），要有账号目录和会话编号才读得了。 */
export function subagentsOf({ client, ...ctx }) {
  const read = agentOf(client).background?.subagents;
  if (read === 'engine') return engine(ctx);
  return read && ctx.home && ctx.sessionId ? read(ctx) : null;
}
