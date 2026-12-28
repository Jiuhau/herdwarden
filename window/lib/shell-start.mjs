import { setTimeout as sleep } from 'node:timers/promises';

export const SHELL_WAIT_MS = 180_000;

export function shellPromptShown(screen) {
  const last = String(screen ?? '').trimEnd().split(/\r?\n/).pop().trim();
  // 窄屏会隐藏时钟。要求同一行有分段标记、段内文字和闭合符。
  if (/[\uE0B0\uE0B6][^\r\n]*[^\s\uE0B0-\uE0BF]\s*[\uE0B0\uE0B4\uE0B6]$/.test(last)) return true;
  // oh-my-posh 的路径可能折行，也可能只剩时钟。单有目录名可能是加载消息或草稿。
  if (/^(?:PS\s+|[A-Z]:[\\/])/i.test(last)) return /^[^>]+>$/.test(last);
  if (/(?:^|\s)\d{1,2}:\d{2}:\d{2}/.test(last)) return /\d{1,2}:\d{2}:\d{2}$/.test(last);
  return /[$#%❯➜»]$/.test(last);
}

function foreground(info, paneId) {
  const shell = info?.shell_pid, front = info?.foreground_processes;
  if (info?.pane_id !== paneId || !Number.isSafeInteger(shell) || shell <= 0 ||
      !Array.isArray(front) || !front.length) return '未知';
  const jobs = front.filter(p => p?.pid !== shell);
  if (!jobs.length) return '仅终端';
  return jobs.every(p => /^oh-my-posh(?:\.exe)?$/i.test(p?.name)) ? 'oh-my-posh' : '其他进程';
}

// 只轮询只读证据。busy、超时、丢回执和所有权变化都不能证明可以再发一次。
export async function startInShell({ paneId, guard, screen, processes, start, requirePrompt = false, now = Date.now, wait = sleep }) {
  // 中控台接管已有会话沿用原来的 90 秒预算和异步身份核验，保留它的错误码。
  if (requirePrompt) {
    const until = now() + 90_000;
    for (;;) {
      await guard();
      const ready = shellPromptShown(await screen());
      if (ready) await guard();
      if (now() >= until) throw Error(`新面板的终端 90 秒还没启动好（面板 ${paneId}）`);
      if (ready) return start();
      await wait(Math.min(500, until - now()));
    }
  }
  const since = now(), deadline = since + SHELL_WAIT_MS;
  let view = '未知', front = '未知', sent = false;
  async function inspect() {
    const live = await guard();
    if (live.occupied) { view = front = '未读取'; return live.occupied; }
    const text = await screen();
    view = shellPromptShown(text) ? '提示符' : !text ? '空白或不可读' :
      /PowerShell|Loading .*profiles/i.test(text) ? '启动横幅' : '未识别提示符';
    front = foreground(await processes(), paneId);
    return front === '其他进程' ? '前台已占用' : null;
  }
  const failure = (reason, cause) => Object.assign(Error(
    reason + '（面板 ' + paneId + '，本阶段 ' + (now() - since) + 'ms，屏幕=' + view +
    '，前台=' + front + '，启动请求=' + (sent ? '已发，不重发' : '未发') + '）', { cause }),
    { keepPane: true });
  for (;;) {
    const occupied = await inspect();
    if (occupied) throw failure(occupied);
    if (view === '提示符' && front === '仅终端') {
      const live = await guard();
      if (live.occupied) throw failure(live.occupied);
      if (now() < deadline) break;
    }
    if (now() >= deadline) throw failure('新面板的终端 ' + SHELL_WAIT_MS / 1000 + ' 秒还没启动好');
    await wait(Math.min(now() - since < 5000 ? 500 : 2000, deadline - now()));
  }
  sent = true;
  try { return await start(); }
  catch (error) {
    let state;
    try { state = await inspect(); } catch { state = '面板身份无法复核'; }
    throw failure((state ? state + '。' : '') + error.message, error);
  }
}
