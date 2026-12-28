// 三家排队时的屏幕样本。下面几个函数按各家程序的画法拼（Codex 0.180.0 和 Kimi 2.10.1 源码、agy 1.6.2 程序），内容是编的；
// screens 里是真机读屏，去掉了账号、目录和窗口名。
import fs from 'node:fs';
export const realScreen=name=>fs.readFileSync(new URL('./screens/'+name+'.ansi',import.meta.url),'utf8');
export const dim=text=>'\x1b[2m'+text+'\x1b[0m';
export const color=(rgb,text)=>'\x1b[38;2;'+rgb+'m'+text+'\x1b[0m';

// 输入框上方那行提示位，周额度偏低时画这句
export const WEEKLY=color('196;167;103','⚠ weekly limit: 14% left · resets at 08:51 on 27 Dec · /status');
const shade=text=>'\x1b[48;2;65;69;76m'+text+'\x1b[0m';
export function codexScreen(items,{head='Queued follow-up inputs',hint=true,rule=100,above=[],below=[],tip=WEEKLY,composer='Ask Codex to do anything'}={}) {
  const lines=[dim('• ')+'做完了。','',dim('─ Worked for 1m 05s '+'─'.repeat(rule-20)),'',...above];
  if (items.length) {
    lines.push(dim('• ')+head+(head.includes('next tool call') ? dim(' (press ')+'esc'+dim(' to interrupt and send immediately)') : ''));
    for (const rows of items) rows.forEach((row,i)=>lines.push(row==='' ? '' : i ? '    '+dim(row) : dim('  ↳ ')+'\x1b[2;3m'+row+'\x1b[0m'));
    if (hint && !head.includes('Messages')) lines.push('    \x1b[1m⇧←\x1b[0m'+dim(' edit last queued message'));
    lines.push(...below);
  }
  // tip 为 null 时连提示位都没有：版面被裁
  if (tip!==null) lines.push(tip && ' '.repeat(Math.max(4,rule-tip.replaceAll(/\x1b\[[\d;]*m/g,'').length-1))+tip);
  lines.push(shade(' '.repeat(rule)),'\x1b[1m›\x1b[0m '+dim(composer),shade(' '.repeat(rule)),dim('  GPT-5.6-Sol medium · /tmp/project'),'');
  return lines.join('\n');
}
export function kimiScreen(items,hint='↑ to edit · will send after current task') {
  const lines=['● 做完了。',''];
  if (items.length) {
    lines.push(' '+color('74;74;74','─'.repeat(80)));
    for (const item of items) lines.push(' '+color('91;192;190','  ❯ '+item));
    lines.push(' '+color('136;136;136','  '+hint));
  }
  lines.push(' '+color('74;74;74','╭'+'─'.repeat(78)+'╮'),' │ >'+' '.repeat(75)+'│',' '+color('74;74;74','╰'+'─'.repeat(78)+'╯'),' K3 · ctx 12%','');
  return lines.join('\n');
}
export function kimiBusy(items = [], hint) {
  const status = String.raw` K3.2 Flash（low） · 实测·kimi忙时热键 · 上下文已用 2.5万 · 5h 剩 100% (4时02分后重置) · 月 剩 21% (7天12时07分后重置) · C:\demo\sample-app · 权限 危险模式`;
  return kimiScreen(items, hint)
    .replace('● 做完了。\n\n', '  🌓 Working… · Press Ctrl+B to run in background\n')
    .replace(' K3 · ctx 12%', status + '\n' + ' '.repeat(240) + 'context: 3% (24k/1M)');
}
// 只画首行，后面还有就加 ...
export const agyRow=text=>'▸ '+text.split('\n')[0]+(text.includes('\n') ? '...' : '');
export function agyScreen(rows,{hint=false}={}) {
  const rule='─'.repeat(80);
  return ['  做完了。','',...rows.map(row=>dim(row)),rule,'>',rule,hint ? '  Press up to edit queued messages' : 'Gemini 4 Neon（high）',''].join('\n');
}
