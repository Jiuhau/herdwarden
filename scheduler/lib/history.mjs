// 重订阅只恢复实时推送。优先从本轮开始前的游标增量读，失效时倒翻到本轮用户消息。
// 按时间线区间覆盖已投影的行，避免用相同文字误去重。
export async function replySince(fetch, run) {
  return (await historySince(fetch, run)).text;
}

export async function historySince(fetch, run, turn) {
  const start = JSON.parse(run?.cursor ?? 'null');
  const base = { limit: 100, projection: 'projected' };
  const pages = [], seen = new Set();
  let cursor = start, forward = !!cursor;
  for (;;) {
    const direction = forward ? 'after' : cursor ? 'before' : 'tail';
    const page = await fetch({ ...base, direction, ...(cursor && { cursor }) });
    if (forward && (page.reset || page.staleCursor || page.gap || page.endCursor?.epoch !== start.epoch)) {
      forward = false;
      cursor = null;
      pages.length = 0;
      continue;
    }
    if (forward) pages.push(page);
    else pages.unshift(page);
    // An intervening steer can create another user_message in the same native turn.
    // Include its earlier receipts when the terminal event identifies that turn.
    const atTurnStart = turn && page.entries[0]?.turnId === turn;
    if (forward ? !page.hasNewer : !page.hasOlder || (!atTurnStart && page.entries.some(e => e.item.type === 'user_message'))) break;
    cursor = forward ? page.endCursor : page.startCursor;
    const key = direction + JSON.stringify(cursor);
    if (!cursor || seen.has(key)) throw new Error('时间线翻页没有进展');
    seen.add(key);
  }
  const entries = pages.flatMap(p => p.entries);
  const index = entries.findLastIndex(e => e.item.type === 'user_message');
  // Codex 首轮可能只有 assistant_message，续跑须有游标或本轮提交记录。
  if (index < 0 && (start ? !forward : run?.message_id)) return { text: '', tools: null };
  const boundary = entries[index];
  if (start && !forward && boundary.item.clientMessageId !== run.message_id &&
      !(pages.at(-1).endCursor?.epoch === start.epoch && boundary.seqEnd > start.seq)) return { text: '', tools: null };
  const rows = new Map(), calls = new Map();
  for (const row of entries.slice(index + 1)) {
    if (row.item.type !== 'assistant_message' || !row.item.text?.trim()) continue;
    rows.set(row.seqStart, row);
  }
  const last = [...rows.values()].sort((a, b) => b.seqEnd - a.seqEnd)[0];
  const evidence = turn && last?.turnId === turn ? entries.filter(row => row.turnId === turn) : entries.slice(index + 1);
  for (const row of evidence) {
    if (row.item.type === 'tool_call') calls.set(row.item.callId ?? row.seqStart, row.item);
  }
  const complete = !pages.some(p => p.gap || p.reset || p.staleCursor) &&
    (index >= 0 || forward || (!run?.message_id && !start && !pages[0]?.hasOlder));
  return { text: last?.item.text.trim() ?? '', tools: complete ? [...calls.values()] : null };
}
