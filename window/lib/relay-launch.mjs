// 巡查在面板外发起。固定旧会话、终端和写稿前的游标，分屏前再核一次，之后新增的输入交给 receive。
import fs from 'node:fs';
import path from 'node:path';
import { startRelayWorker } from '../../scheduler/lib/relay-worker.mjs';
import { gradeOf } from '../../src/difficulty.mjs';
import { nativeSessionSettings } from '../skills/handoff/scripts/session-settings.mjs';
import { agentOf, cleanEnv } from '../../src/agents/index.mjs';
import { accountEnv, sessionOwner } from '../bin/agents-registry.mjs';
import { paneIdentity, sameTerminal, sameWindow } from '../bin/window-identity.mjs';
import { createTemporaryWindows, stillTemporary } from '../bin/temporary-windows.mjs';
import { inspectEditor, visibleScreen } from '../bin/dispatch-readiness.mjs';
import { lastEvent } from './patrol-records.mjs';
import { candidates, readBoard, relaySettings } from '../../src/dispatch-board.mjs';
import { call } from '../../scheduler/lib/client.mjs';
import { captureCursor } from '../bin/dispatch-native-evidence.mjs';
import { createReportStore, inOnePass } from '../hooks/dispatch-reports.mjs';
import { HANDOFFS } from './settings.mjs';

export function relayService(settings, maxAge, readSession = nativeSessionSettings) {
  const { board } = readBoard(settings.board);
  return {
    policy: (parent, now) => relaySettings({ parent, board, now }),
    pick: args => candidates({ ...args, board, settings }),
    difficulty(window) {
      const model = readSession(window.client, window.sessionId).model;
      const lookup = name => name && gradeOf(window.client, name, { tiers: settings.modelTiers, old: settings.challengeModels });
      const exact = lookup(model);
      const grade = exact?.listed ? exact : lookup(agentOf(window.client).window?.dispatchModel?.(model));
      return grade?.listed ? ({ fast: 'easy', daily: 'normal', hard: 'hard' }[grade.grade] ?? 'hard') : 'hard';
    },
    now: Date.now, staleMs: settings.quotaStaleMinutes * 60_000, maxAge,
    snapshot: parent => call(settings, 'relay-snapshot', { parent }),
    capture: (window, owner) => captureCursor(window, { ...process.env, ...accountEnv(owner.account) }),
    files(window) {
      const reports = createReportStore();
      return inOnePass(reports, () => reports.tasks().map(task => reports.binding(task))
        .filter(b => b?.ledger && sameWindow(reports.ownerOf(b), window)).map(b => b.ledger));
    },
    launch: args => launchRelay(args, path.join(settings.data, 'patrol')),
  };
}

export function launchRelay({ id, window, account, target, cwd, body, cursor, event, simulate }, patrolDir) {
  const dir = path.join(HANDOFFS, 'quota-relay');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.md');
  fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
  const env = { HERDR_BIN_PATH: process.env.HERDR_BIN_PATH, HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
    ...cleanEnv(), ...accountEnv(account), HERDR_ENV: '1',
    HERDR_PANE_ID: window.paneId, HERDR_TAB_ID: window.tabId, HERDR_WORKSPACE_ID: window.workspaceId,
    AI_POOL_ACCOUNT: account, DISPATCH_ROLE: '', DISPATCH_MAIN_PANE: '', DISPATCH_TOKEN: '', AI_POOL_TASK: '' };
  for (const key of agentOf(window.client).sessionEnv ?? []) env[key] = window.sessionId;
  const args = ['--patrol-relay', '--handoff', file,
    '--cwd', cwd, '--kind', target.client, '--account', target.account, '--model', target.model];
  if (target.effort && target.effort !== 'none') args.push('--effort', target.effort);
  const request = { kind: 'quota-relay', id, sentAt: Date.now(), args, env,
    proof: { window, cursor, event, simulate, account } };
  if (process.send && !simulate) return new Promise((resolve, reject) =>
    process.send(request, error => error ? reject(error) : resolve()));
  // 手工指定的临时窗不在定时巡查的进程树里。
  startRelayWorker(patrolDir, request);
}

export function verifyRelaySource(proof, original, herdr) {
  const { window, account, event, simulate } = proof;
  if (!original.canDispatch || !sameTerminal(window, original)) throw Error('原窗口身份已变');
  const { client, paneId, sessionId } = window;
  const fresh = herdr('agent', 'get', paneId)?.result?.agent;
  if (!sameTerminal(window, paneIdentity(fresh)) || !['idle','done'].includes(fresh.agent_status) ||
      inspectEditor(fresh, visibleScreen, true).blocker) throw Error('旧窗不再空闲或输入框有字');
  const owner = sessionOwner(client, sessionId);
  if (!owner || account !== owner.account) throw Error('原账号已变');
  const file = agentOf(client).context?.file?.(owner.home, sessionId) ?? owner.file;
  const last = lastEvent(client, sessionId, file);
  if (simulate ? !stillTemporary(createTemporaryWindows().read(paneId), window) || last.kind !== 'done'
    : last.kind !== 'quota' || !event.id || last.id !== event.id || last.at !== event.at) throw Error('旧窗这一轮已变或不符合接力条件');
}
