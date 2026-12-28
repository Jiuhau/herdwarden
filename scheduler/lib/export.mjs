// 一个任务的完整记录写成一份 Markdown，替代旧台账。只摆事实，不下结论。
import { REASON } from './store.mjs';

const time = (t) => t ? new Date(t).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '';
// 正文里可能自带代码块，围栏比里面最长的多一个
const block = (text) => { const n = Math.max(2, ...[...String(text).matchAll(/`{3,}/g)].map((m) => m[0].length)); const f = '`'.repeat(n + 1); return `${f}text\n${text}\n${f}`; };
const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${' --- |'.repeat(head.length)}`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');

export function toMarkdown(store, t, steps = []) {
  const out = [`# ${t.name}`, ''], part = (title, body) => out.push(`## ${title}`, '', body, '');
  const runs = store.all('SELECT * FROM runs WHERE task=? ORDER BY n', t.id), events = store.all('SELECT * FROM events WHERE task=? ORDER BY seq', t.id).map((e) => ({ ...e, data: e.data ? JSON.parse(e.data) : {} }));
  out.push(table(['项', '内容'], [['编号', t.id], ['状态', t.status.label], ['主窗', `${t.parentName ?? ''} ${t.parent}`], ['类别', t.category], ['AI', `${t.client} / ${t.account} / ${t.model} / ${t.effort ?? '不分档位'}`],
    ['谁选的', t.chosenBy === 'user' ? `用户点名：${t.userQuote}` : '主窗指定'], ['理由', t.reason], ['账号怎么定的', t.pickHow], ['线路', t.route], ['工作目录', t.cwd], ...(t.paths.length ? [['会改的', t.paths.join('；')]] : []),
    ...(t.devices.length ? [['要用的模拟器', t.devices.join('、')]] : []), ...(t.retryOf ? [['重派自', t.retryOf]] : []), ['派发时间', time(t.createdAt)], ['续接', `${t.handoffs} 次`], ['现在的会话', t.sessionId ?? '没有']]), '');
  part('任务正文', block(t.prompt));
  part('每轮经过', runs.length ? table(['轮', '开始', '结束', '结果', '说明'], runs.map((r) => [r.n, time(r.started_at), time(r.ended_at), r.ended_at ? REASON[r.end_reason] ?? r.end_reason : '还没结束', r.detail])) : '还没开始跑。');
  for (const r of runs) if (r.result) part(`第 ${r.n} 轮的回复`, block(r.result));
  if (t.messages.length) part('插话和续跑', t.messages.map((m) => `- ${time(m.at)}（${m.effective}）\n\n${block(m.text)}`).join('\n'));
  const asks = store.all('SELECT * FROM permissions WHERE task=? ORDER BY at', t.id);
  if (asks.length) part('授权请求', table(['时间', '内容', '处理', '处理时间'], asks.map((p) => [time(p.at), p.title, { allow: '允许', deny: '拒绝', ended: '任务先结束了' }[p.decision] ?? '还没处理', time(p.resolved_at)])));
  if (t.refusals.length) part('拒绝', table(['时间', '范围', '理由原文', '标签', '后来谁做成', '作废理由'], t.refusals.map((r) => [time(r.at), r.scope === 'whole' ? '整项' : '部分', r.reason, r.tags.join('、'), r.done_by, r.void_reason])));
  const moves = events.filter((e) => e.kind === 'transferred' || e.kind === 'takeover' || e.kind === 'takeover-released' || e.kind === 'continued');
  if (moves.length) part('转归属、接管、续接', moves.map((e) => `- ${time(e.at)} ${e.kind === 'transferred' ? `主窗从 ${e.data.from} 换成 ${e.data.to}` : e.kind === 'takeover' ? '接管到终端' : e.kind === 'continued' ? `第 ${e.data.n} 轮后${e.data.to ? `额度用完，从 ${e.data.from} 换到 ${e.data.to}，` : ''}换新会话，原会话 ${e.data.session}，续接文件 ${e.data.file}` : '从终端放回后台'}`).join('\n'));
  const box = store.all('SELECT * FROM inbox WHERE task=? ORDER BY id', t.id), how = { woke: '叫醒了主窗', toast: '主窗忙，弹了桌面通知', gone: '主窗不在，弹了桌面通知', self: '主窗自己停的，不用通知' };
  if (box.length) part('给主窗的消息', table(['时间', '消息', '怎么送的', '签收'], box.map((i) => [time(i.at), i.summary, how[i.notified] ?? '没送到', time(i.read_at)])));
  steps.forEach((list, i) => part(steps.length > 1 ? `第 ${i + 1} 个会话的过程` : '过程', list.map((e) => e.type === 'tool_call' ? `- ${time(e.at)} 用工具 ${cell(e.name)}${e.status ? `（${e.status}）` : ''}` : e.text ? `**${{ user_message: '任务方', assistant_message: 'AI', reasoning: 'AI 思考' }[e.type] ?? e.type}**\n\n${block(e.text)}` : '').filter(Boolean).join('\n\n')));
  return out.join('\n').trimEnd() + '\n';
}
