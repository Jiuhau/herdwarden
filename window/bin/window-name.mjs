// Sole double-name entry. --verify is always read-only.
import fs from 'node:fs';
import { completeClaudePending, ensureProvisionalName, nameCurrentWindow, sweepPlaceholderTabs, syncObservedTitle } from './window-naming.mjs';
import { agentOf } from '../../src/agents/index.mjs';
import titleSignal from './window-title-signal.cjs';

const argv = process.argv.slice(2);
if (argv.length === 2 && argv[0] === '--observe-native') {
  try {
    const request = JSON.parse(Buffer.from(argv[1], 'base64url').toString('utf8'));
    if (!agentOf(request.client).window?.naming?.follows || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(request.sessionId || '') ||
        !/^[a-f0-9]{64}$/.test(request.signature || '')) process.exit(2);
    const file = titleSignal.cacheFile(request.client, request.sessionId);
    const readState = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    if (readState().signature !== request.signature) process.exit(0);
    const claimSubmit = () => {
      if (readState().signature !== request.signature) return false;
      // Do not re-send an uncertain submission on a later status refresh.
      return titleSignal.claimSubmit(request.signature);
    };
    if (await syncObservedTitle(request, { claimSubmit })) {
      const state = readState();
      if (state.signature === request.signature) fs.writeFileSync(file, JSON.stringify({ ...state, complete: true }));
    }
  } catch {}
  process.exit(0);
}
if (process.env.AGENT_TASK_ID) {
  console.log('后台任务没有窗口，不用起名，直接做任务。');
  process.exit(0);
}
// 开窗占位：只在标签还空着时落一个糙名字，正式名照常由双命名盖掉。
if (argv[0] === '--provisional' || argv[0] === '--sweep-tabs') {
  try {
    if (argv[0] === '--provisional') {
      const result = ensureProvisionalName({ cwd: argv[1] || process.cwd() });
      console.log(result.changed ? '已落临时名 ' + result.name : '未改本窗标签：' + (result.reason || '标签未回读到临时名'));
    }
    // 顺手把别的裸标签也补上：它们多半属于没有客户端的面板，没有钩子会管。
    const swept = sweepPlaceholderTabs();
    console.log(swept.length ? '补了 ' + swept.length + ' 个裸标签：' + swept.map(x => x.name).join('、') : '没有裸标签要补');
  } catch (e) { console.error(e.message); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
}
const flags = argv.filter(a => ['--name64', '--verify', '--json', '--complete-pending'].includes(a));
const names = argv.filter(a => !flags.includes(a));
try {
  if (names.some(a => a.startsWith('--'))) throw new TypeError('未知选项：仅允许双命名或只读核验');
  if (flags.includes('--name64') && (names.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(names[0]))) throw new TypeError('无效的编码名字');
  const title = flags.includes('--name64') ? new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(names[0], 'base64url')) : names.join(' ');
  if (flags.includes('--verify') && flags.includes('--complete-pending')) throw new TypeError('只读核验不能与续办同时使用');
  const result = flags.includes('--complete-pending') ? await completeClaudePending(title)
    : await nameCurrentWindow(title, { mode: flags.includes('--verify') ? 'verify' : 'both' });
  const verify = flags.includes('--verify');
  if (flags.includes('--json')) console.log(JSON.stringify(result));
  else if (result.complete) console.log(`已命名「${result.name}」，两层都对上了。`);
  else if (result.visible && !verify) {
    // 标签就是别人找本窗的依据，它对了这次命名就算数，会话名自己会跟上。
    console.log(`已命名「${result.name}」，窗口已经能按这个名字找到。`);
    console.log(result.session.status === 'pending'
      ? '客户端自己的会话名会在窗口空闲时自动落地，不用再管。'
      : `客户端自己的会话名这次没对上（${result.session.detail}），不影响干活。`);
  } else {
    console.log('会话名 [' + result.session.status + '] ' + result.session.detail);
    console.log('Herdr 标签 [' + result.tab.status + '] ' + result.tab.detail);
  }
  process.exitCode = result.complete || (result.visible && !verify) ? 0 : 1;
} catch (e) {
  console.error(e.message);
  console.error('用法：node window-name.mjs [--verify] [--json] "项目·在做什么"');
  process.exitCode = 2;
}

