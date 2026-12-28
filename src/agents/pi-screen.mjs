// Pi 1.12 的编辑框只有上下横线。用框下面的原生页脚或本机页脚定位，正文里的横线不算。
import { stripVTControlCharacters as plain } from 'node:util';
import { COVER } from './screen.mjs';

const border = /^─{8,}$/;
// CustomEditor.renderTopBorder 把 Loader 第一行嵌进边框。窄屏可能只显示提示的前几个词。
// 不接受隐藏编辑行的 ↑ N more、重试、压缩等其它状态。
const working = /^── [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working(?: \(esc(?: to(?: interrupt\))?)?)? ─+$/i;
const pending = /^(?:(?:Steering|Follow-up):|↳ .*(?:…|\.\.\.)$)|to edit (?:all )?queued messages/i;
const scanRows = 14; // 七行页脚、三行编辑框，还要看见上方的队列或选择提示。
const covered = screen => plain(screen).split(/\r?\n/).slice(-scanRows).some(line =>
  /Trust project folder\?|(?:Compacting context|Summarizing branch|Retrying \().*to cancel|esc to (?:cancel|close|go back)/i.test(line) ||
  COVER.test(line) || /^(?:选择|审批|确认操作|请选择|select\b|choose\b|approval\b|approve\b|allow\b|permission required|confirm\b|[❯▶]|do you want to\b)/i.test(line.trim()) ||
  /[\[(]y\/n[\])]|press enter\b|\b(?:enter to (?:select|confirm|accept)|esc to (?:dismiss|back)|to navigate)\b/i.test(line) ||
  pending.test(line.trim()));
const dir = /^(?:[A-Z]:[\\/]|~(?:[\\/ ]|$)|\/)/i;
const rows = screen => plain(screen || '').trimEnd().split(/\r?\n/).map(line => line.trim());

// FooterComponent 固定输出路径和统计两行。窄屏时统计可能在上下文之前就被裁掉。
const usage = /(?:^|\s)(?:\d+(?:\.\d+)?%|\?)\/\d+(?:\.\d+)?[km]?(?=\s|$)/i;
const clippedStats = /^(?:[↑↓RW]\d|CH\d|\$\d|\d+(?:\.\d+)?%\/|\?\/).*\.\.\.$/;
function layout(after) {
  if (after.length === 2 && dir.test(after[0]) && (usage.test(after[1]) || clippedStats.test(after[1]))) {
    const parts = after[0].split(' • ');
    return { name: parts.length === 2 && !parts[1].endsWith('...') ? parts[1] : null };
  }
  // 本机页脚只在字段之间换行，超宽的单个字段以 … 收尾。
  if (!after.length || after.length > 6 || after.some(line => !line)) return null;
  const fields = after.join(' · ').split(' · ');
  if (fields.length !== 6 || !/^(?:.+（[^）]+）|.+…)$/.test(fields[0]) || !fields[1] ||
      !/^上下文已用(?: .+|…)$/.test(fields[2]) || !/^额度 .+/.test(fields[3]) ||
      !dir.test(fields[4]) || !/^权限 .+/.test(fields[5])) return null;
  return { name: /…$|^未命名会话$/.test(fields[1]) ? null : fields[1] };
}

function footer(after) {
  // 两种页脚都至多追加一行扩展状态，不能跨过弹窗或另一条边框。
  return layout(after) ?? (after.at(-1) && !border.test(after.at(-1)) && !covered(after.at(-1))
    ? layout(after.slice(0, -1)) : null);
}

function state({ lines, at }) {
  if (at < 2 || !footer(lines.slice(at + 1)) || covered(lines.join('\n'))) return 'unknown';
  const top = lines[at - 2];
  if (top !== lines[at] && !(working.test(top) && top.length === lines[at].length)) return 'unknown';
  // 工作中若还有更早的工作边框，末尾的横线可能是多行草稿的一部分。
  if (lines.slice(0, at - 2).some(line => working.test(line))) return 'unknown';
  return lines[at - 1] === '' ? 'empty' : 'draft';
}
function whileBusy(screen) {
  const lines = rows(screen).slice(-scanRows);
  return state({ lines, at: lines.findLastIndex(line => border.test(line)) });
}

export default {
  composer: { scanRows, marker: border, blank: /^$/, state, covered, whileBusy },
  // TUI 流式输出中按 Enter 会走 streamingBehavior: steer。无需补按；截断或多条队列不能确认送达。
  busySteers: true,
  waitingFor(screen, expected) {
    const lines = rows(screen), top = lines.findLastIndex(line => border.test(line)) - 2;
    return top >= 2 && !/[\r\n]|…$/.test(expected) && lines[top - 2] === 'Steering: ' + expected &&
      /^↳ .+ to edit all queued messages$/.test(lines[top - 1]) && !pending.test(lines[top - 3] || '') &&
      whileBusy(lines.slice(top).join('\n')) === 'empty';
  },
  queued: screen => rows(screen).some(line => pending.test(line)) ? { unread: true } : null,
  interruptHint: /^(?:\S+ )?Working \(esc to interrupt\)$/i,
  interruptBelow: lines => border.test(lines[0]) && lines[0] === lines[1] && Boolean(footer(lines.slice(2))),
  startup: { trust: [/Trust project folder\?/i, /load .{0,40}settings and resources|Trust (?:this|the) /i] },
};

// 首句前 --name 只在内存，读取编辑框下方的原生名字，不能拿终端标题或标签代替。
export function startupTitle(screen, name) {
  const lines = rows(screen);
  const at = lines.findLastIndex(line => border.test(line));
  return state({ lines, at }) === 'empty' && !/(?:…|\.\.\.)$/.test(name) && footer(lines.slice(at + 1)).name === name;
}
