import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectStartupPrompt, readScreen, settleStartup, StartupBlocked } from './startup-guard.mjs';
import { emptyPrompt } from '../bin/dispatch-readiness.mjs';

const TRUST = {
  claude: ' Quick safety check: is this a project you created or one you trust?\n ❯ 1. Yes, I trust this folder\n   2. No, exit',
  codex: ' Trust this folder? Codex can read, edit, and run files here.\n › 1. Trust and continue\n   2. Quit',
  agy: ' Accessing workspace:\n Do you trust the contents of this project?\n > Yes, I trust this folder\n   No, exit',
  kimi: ' Trust this project?\n ❯ Trust and continue\n   Exit',
};
const OTHERS = {
  login: ' Select login method:\n ❯ 1. Claude account',
  terms: ' Updates to Consumer Terms and Policies',
  permission: ' WARNING: Claude Code running in Bypass Permissions mode\n 2. Yes, I accept',
  update: ' Update available! 1.0 -> 2.0\n › 1. Update now\n   2. Skip',
};
const RULE = '─'.repeat(20);

test('四家的信任提示认得出，别的提示分得开，正常界面不误报', () => {
  for (const screen of Object.values(TRUST)) assert.equal(detectStartupPrompt(screen)?.kind, 'trust');
  for (const [kind, screen] of Object.entries(OTHERS)) assert.equal(detectStartupPrompt(screen)?.kind, kind);
  assert.equal(detectStartupPrompt(`${RULE}\n❯ \n${RULE}\n  auto mode on`), null);
  assert.equal(detectStartupPrompt('PS X:\\fixture>'), null);
  // 补齐 Claude 新增启动弹窗：外部引用、git settings 信任提示与远程控制提示
  assert.equal(detectStartupPrompt('Allow external CLAUDE.md file imports?\n❯ 1. Yes, allow external imports\n  2. No, disable external imports')?.kind, 'imports');
  assert.equal(detectStartupPrompt("This project's CLAUDE.md or .claude/rules imports files outside the current working directory.")?.kind, 'imports');
  assert.equal(detectStartupPrompt("This folder's git settings can make git run other programs. Trusting the folder also applies to Claude Code")?.kind, 'trust');
  assert.equal(detectStartupPrompt('Turn on remote control?\n❯ 1. Keep off')?.kind, 'choice');
  assert.equal(detectStartupPrompt('Keep remote control on?\n❯ 1. Keep on')?.kind, 'choice');
});

function fake(screens) {
  const calls = [];
  const herdr = (...args) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'pane') return { result: { read: { text: screens.length > 1 ? screens.shift() : screens[0] } } };
    return { result: { agent: { agent_status: 'idle' } } };
  };
  return { herdr, calls };
}
const options = (f, extra = {}) => ({ herdr: f.herdr, paneId: 'w1:p3', check: () => ({ client: 'claude' }), ready: () => true,
  wait: async () => {}, ...extra });

test('没提示直接过；有提示只通知一次，点完接着走，全程不按键', async () => {
  const seen = [];
  const clear = fake(['❯']);
  assert.equal(await settleStartup(options(clear, { onBlocked: (p) => seen.push(p.kind) })), false);
  const f = fake([TRUST.claude, TRUST.claude, TRUST.claude, '❯']);
  assert.equal(await settleStartup(options(f, { onBlocked: (p) => seen.push(p.kind) })), true);
  assert.deepEqual(seen, ['trust']);
  assert.ok(f.calls.every((call) => ['pane read', 'agent get'].includes(call)));
});

test('等满仍没点报 startup_blocked；非信任提示同样只等不点', async () => {
  for (const [kind, screen] of [['trust', TRUST.codex], ['login', OTHERS.login]]) {
    const f = fake([screen]);
    let clock = 0;
    await assert.rejects(settleStartup(options(f, { waitMs: 1000, now: () => (clock += 400) })),
      (e) => e instanceof StartupBlocked && e.code === 'startup_blocked' && e.prompt.kind === kind);
    assert.ok(f.calls.every((call) => ['pane read', 'agent get'].includes(call)));
  }
});

test('清单认不出但 Herdr 报卡住、提示被折行，一样只等不发话', async () => {
  assert.equal(detectStartupPrompt(' Do you trust the contents of\n this project?\n > Yes, I trust\n this folder')?.kind, 'trust');
  const seen = [];
  let reads = 0;
  const herdr = (part) => part === 'pane' ? { result: { read: { text: '某个没见过的确认框' } } }
    : { result: { agent: { agent_status: ++reads < 3 ? 'blocked' : 'idle' } } };
  assert.equal(await settleStartup(options({ herdr }, { onBlocked: (p) => seen.push(p.kind) })), true);
  assert.deepEqual(seen, ['unknown']);
});

test('Claude 新窗口输入框里的灰色示例算空，打出来的同样字样算草稿', () => {
  const claude = (row) => `${RULE}\n${row}\n${RULE}\n  auto mode on`;
  assert.equal(emptyPrompt('claude', claude('❯ \x1b[2mTry "fix lint errors"\x1b[0m')), true);
  assert.equal(emptyPrompt('claude', claude('❯ Try "fix lint errors"')), false);
  assert.equal(emptyPrompt('claude', claude('❯ 半句话')), false);
  assert.equal(emptyPrompt('claude', TRUST.claude), false);
});

test('用户往上翻着看历史时，读到的仍是底部的输入框', () => {
  const bottom = `${RULE}\n❯ \n${RULE}\n  auto mode on`;
  // Herdr 0.9.5 隔离实测：翻上去以后 visible 给翻到的那一段，recent 照给最底下的
  const herdr = (...args) => ({ visible: '历史第 145 行\n历史第 146 行', recent: bottom })[args[args.indexOf('--source') + 1]];
  assert.equal(emptyPrompt('claude', readScreen(herdr, 'w1:p1')), true);
});
