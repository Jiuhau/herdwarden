import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentOf } from '../../../../src/agents/index.mjs';
import { agyDataDir, sessionHome } from '../../../bin/agents-registry.mjs';
import { paneIdentity, sameTerminal } from '../../../bin/window-identity.mjs';
import { promptPane } from '../../../core/program-text.mjs';
import { codexNamingPrompt, stripTerminalReplyNoise } from '../../../bin/window-naming.mjs';

// agy reports its session ID to Herdr, not turn lifecycle. The native input
// transcript is the receipt; a paint-based status or a successful PTY write isn't.
function readAgyTranscript(id, fresh) {
  const file = path.join(agyDataDir(sessionHome('agy', id)), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const stat = fs.statSync(file, { throwIfNoEntry: !fresh });
  if (!stat && fresh) return []; // 新会话首次输入前还没有日志，投递后仍须读到完整原文
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('agy 续窗原生记录异常');
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

export function transcriptInput(content) {
  const text = content.match(/^<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>(?:\r?\n|$)/)?.[1] ?? content;
  return stripTerminalReplyNoise(text);
}

function inputs(records, name, combined) {
  const messages = records.filter(row => row.type === 'USER_INPUT').map(row => {
    if (typeof row.content !== 'string' || row.status !== 'DONE') throw Error('agy 原生用户消息尚不可确认');
    return transcriptInput(row.content);
  });
  if (combined) return messages;
  const boot = messages.shift();
  if (boot !== codexNamingPrompt(name)) {
    throw Error('agy 原生记录与本次启动命名不符');
  }
  // 开窗时会话没登记上的，命名那句补过一次（window-naming.mjs），一字不差的不算后续输入
  while (messages[0] === boot) messages.shift();
  return messages;
}

export function agyHandoffDelivery({ to, name, herdr, check, combined = false, fresh = false, read = readAgyTranscript,
  wait = sleep, clock = Date.now }) {
  const agent = () => {
    check();
    const seen = herdr('agent', 'get', to.paneId)?.result?.agent;
    const identity = paneIdentity(seen);
    if (!sameTerminal(to, identity) || identity.tabId !== to.tabId) throw Error('agy 投递目标已换会话、终端或标签');
    return seen;
  };
  const history = () => {
    agent();
    const records = read(to.sessionId, combined && fresh);
    return { records, messages: inputs(records, name, combined) };
  };
  const ready = ({ allowFocused = false } = {}) => {
    const state = agent();
    if (!allowFocused && state.focused !== false || !['idle', 'done'].includes(state.agent_status) ||
        state.interactive_ready !== true ||
        !agentOf(to.client).window.composer.idle(herdr('agent', 'read', to.paneId, '--source', 'recent', '--lines', '40'))) {
      throw Error('agy 续窗非空闲、已被聚焦或不能确认输入框为空，未提交');
    }
    const { records, messages } = history();
    if (messages.length !== 0 || (combined ? records.length !== 0 : records.at(-1)?.type !== 'PLANNER_RESPONSE' || records.at(-1)?.status !== 'DONE')) {
      throw Error('agy 命名轮未结束或已有后续输入，未提交');
    }
    return state.state_change_seq;
  };
  async function submit(text, { readyMs = 20_000, receiptMs = 20_000, allowFocused = false } = {}) {
    const readyBy = clock() + readyMs;
    for (;;) {
      try {
        const seq = ready({ allowFocused });
        await wait(300);
        if (ready({ allowFocused }) === seq) break;
      } catch (e) {
        if (clock() >= readyBy) throw e;
      }
      if (clock() >= readyBy) throw Error('agy 命名轮后未稳定空闲，未提交');
      await wait(250);
    }
    check();
    let outcome;
    // Do not ask screen detection to confirm the turn. Never retype after an
    // ambiguous write or timeout; the operator can use the anchored resume path.
    try { promptPane(herdr, to.paneId, text); } catch (e) { outcome = e; }
    const receiptBy = clock() + receiptMs;
    for (;;) {
      const { messages } = history();
      if (messages[0] === text && messages.length === 1) { check(); return; }
      if (messages.length) throw Error('agy 原生收到不同或多条输入，保留旧窗，不重发');
      if (clock() >= receiptBy) throw Error(outcome
        ? 'agy 写入失败且未核到原生回执，保留旧窗，不重发'
        : 'agy 写入后未核到原生回执，保留旧窗，不重发');
      await wait(250);
    }
  }
  return { agent, history, ready, submit };
}
