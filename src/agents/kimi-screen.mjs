// Kimi Code 的屏幕：输入框、盖在上面的弹窗和压缩、排队的话、启动时停在什么上。只看不按键，按键在 kimi-tui.mjs。
import { styledLines, statusOnly, contextRow } from './screen.mjs';

export const readable = (screen) => typeof screen === 'string' && Boolean(screen.trim());
export const screenLines = (screen) => readable(screen)
  ? screen.split(/\r?\n/).map((line) => line.trim().replace(/^[│┃]\s*|\s*[│┃]$/g, '')).filter(Boolean)
  : [];
const choice = (line, label) => new RegExp('^(?:(❯|›)\\s+)?' + label + '(?: {2,}\\S.*)?$', 'i').exec(line || '');
const border = /^[─━═╰╯└┘┗┛]{5,}$/;
const navigation = /^↑↓\s*navigate\s*·\s*Enter select(?:\s*·\s*Esc cancel)?$/i;

export function cacheModal(screen) {
  const lines = screenLines(screen).slice(-12);
  const title = /^Cache expired(?:\s*[—–-]\s*The next message re-sends the entire history at full price\.?)?$/i;
  for (let i = 0; i < lines.length; i++) {
    if (!title.test(lines[i])) continue;
    const separateBody = /^The next message re-sends the entire history at full price\.?$/i.test(lines[i + 1]);
    if (/^Cache expired$/i.test(lines[i]) && !separateBody) continue;
    const start = i + (separateBody ? 2 : 1);
    const nativeHeader = /^This session has been idle for .+ and is ~[\d.km]+ tokens\.$/i.test(lines[i - 2]) &&
      navigation.test(lines[i - 1]);
    if (!border.test(lines[i - (nativeHeader ? 3 : 1)] || '')) continue;
    // The installed TUI adds descriptions after an aligned gap and has a fourth choice.
    const labels = ['Compact and continue', 'Start a new session', 'Continue as-is'];
    if (nativeHeader) labels.push("Don['’]t ask me again");
    const options = labels.map((label, offset) => choice(lines[start + offset], label));
    if (options.some((item) => !item) || options.filter((item) => item[1]).length !== 1) continue;
    const footer = lines.slice(start + labels.length);
    if (!footer.some((line) => border.test(line)) || footer.some((line) => !border.test(line) && !navigation.test(line))) continue;
    return { safe: Boolean(options[0][1]) };
  }
  return null;
}

export function hasKimiCacheExpiredModal(screen) {
  return Boolean(cacheModal(screen));
}

export function detectKimiInterruptConfirm(screen) {
  const last = screenLines(screen).filter((line) => !border.test(line)).at(-1) || '';
  if (/^(?:Press Esc again to interrupt(?: the current turn)?|再按(?:一次)?\s*Esc\s*中断(?:当前(?:运行|轮次))?)[.!。]?$/i.test(last)) return 'esc';
  return null;
}

export function isKimiCompacting(screen) {
  return screenLines(screen).slice(-15).some((line) =>
    /^(?:[●◐◓◑◒⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+)?Compacting(?: context| conversation)?[.…]*(?:\s*·\s*Tip: .+)?$/i.test(line) ||
    /^(?:(?:\d+ queued · )?↑ to edit · )?will send after compaction$/i.test(line));
}

// 一轮不管怎么停都会自动发出下一条，屏幕上又把换行压成了空格，所以排队的话只管认出来，等它发。
const HINT = /^(?:\d+ queued · )?↑ to edit · (?:will send after|ctrl-s to steer)/;
function queued(screen) {
  const lines = styledLines(screen);
  let i = lines.findLastIndex(line => /^\s*│\s*>/.test(line.text)) - 1;
  while (i >= 0 && /^[\s╭─╮]*$/.test(lines[i].text)) i--;
  if (i < 1 || !HINT.test(lines[i].text.trim())) return null;
  const above = lines[i - 1];
  const styled = lines[i].at(0).fg && above.at(0).fg && lines[i].at(0).fg !== above.at(0).fg;
  return styled && /^\s*❯ /.test(above.text) ? {unread: true} : null;
}

const covered = screen => hasKimiCacheExpiredModal(screen) || isKimiCompacting(screen) || Boolean(detectKimiInterruptConfirm(screen));
function whileBusy(screen) {
  const lines = styledLines(screen || '').map(l => l.text.trim());
  if (covered(lines.join('\n'))) return 'busy';
  const i = lines.findLastIndex(s => /^│\s*>/.test(s));
  if (i < 1 || !/^╭─+╮$/.test(lines[i - 1])) return 'unknown';
  if (!/^│\s*>\s*│$/.test(lines[i])) return 'draft';
  return /^╰─+╯$/.test(lines[i + 1]) && statusOnly(lines.slice(i + 2)) ? 'empty' : 'unknown';
}

export default {
  composer: { ansi: true, marker: /^│\s*>/, blank: /^│\s*>\s*│?$/,
    /** 盖着弹窗、在压缩、等第二下 Esc：输入框画着也收不到字。 */
    covered, whileBusy },
  nearLimit(screen, used, step) {
    const lines = styledLines(screen || '').map(line => line.text.trim());
    const box = lines.findLastIndex(line => /^│\s*>/.test(line));
    if (box >= 0 && (!/^╰─+╯$/.test(lines[box + 1]) || !statusOnly(lines.slice(box + 2)))) return false;
    const footer = lines.at(-1);
    const context = contextRow.exec(footer);
    if (context?.[2]) {
      const unit = context[3].toLowerCase();
      const capacity = Number(context[2]) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1);
      if (capacity > 0) return used + step >= capacity;
    }
    const percent = Number(context?.[1] ?? footer.match(/ · ctx (\d+)%(?:\s|$)/)?.[1]);
    return percent > 0 && percent <= 100 && used + step >= used * 100 / percent;
  },
  waitingFor(screen, expected, logged, push) {
    if (!queued(screen)) return false;
    const lines = styledLines(screen).map(l => l.text.trim());
    const hint = lines.findLastIndex(s => HINT.test(s));
    return (!push || /^(?:1 queued · )?↑ to edit · ctrl-s to steer\b/.test(lines[hint])) &&
      !/^❯ /.test(lines[hint - 2]) && lines[hint - 1].slice(2).trim() === expected.replace(/\s+/g, ' ');
  },
  // 按键之前要认的几种画面（window.tui），按键在 kimi-tui.mjs
  tui: { readable, lines: screenLines, modal: cacheModal, confirm: detectKimiInterruptConfirm, compacting: isKimiCompacting },
  queued,
  startup: { trust: [/Trust this project\?/i, /Trust and continue|\bExit\b/i] },
};
