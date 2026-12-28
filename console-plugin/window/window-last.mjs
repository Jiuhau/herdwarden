// What was said in a window, read from the AI's own session file. Nothing is guessed: what cannot be read is left out.
//   node window-last.mjs <client> <session>   prints the last few turns as JSON
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { fromManager, managerDir, sharedFile } from '../app/settings.mjs';

const { agents } = (await fromManager(managerDir(), 'src/config.mjs')).places();
const shared = (name) => sharedFile(agents, managerDir(), name);
const { kimiRequest } = createRequire(import.meta.url)(shared('bin/kimi-effort.cjs'));

// 和接手核验用同一个脱壳函数；管家装的是旧版、还没有它时按原样。
const { unwrapPasted } = await import(pathToFileURL(path.join(managerDir(), 'window/lib/pasted.mjs')).href)
  .catch(() => ({ unwrapPasted: (text) => text }));

const STEPS = [1 << 18, 1 << 21, 1 << 24]; // long tool output can push the last reply far up the file
const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const cleanStr = (v) => (typeof v === 'string' ? v.trim() : '');
const cleanEffort = (v) => {
  const s = cleanStr(v).toLowerCase();
  return s && s !== 'none' ? s : null;
};
const textOf = (content, kinds) => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((c) => kinds.includes(c?.type)).map((c) => c.text).join('\n') : '';

// What the program or a hook put into the conversation is not something the user said.
const own = (text) => String(text ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\[Image #\d+\]/g, '[图]').replace(/\n+---\n（调度说明）[\s\S]*$/, '').trim();
const byUser = (text, at) => { const t = own(text); return t && !/^(<|# AGENTS\.md|\[Request interrupted|\[Image: source|Caveat:)/.test(t) ? { who: 'user', text: t, at } : null; };

// One line of a session file -> { who, text, at }, or null when it is not talk.
const READ = {
  claude(r) {
    if (r.isSidechain || r.isMeta || (r.type !== 'assistant' && r.type !== 'user')) return null;
    const text = textOf(r.message?.content, ['text']), at = Date.parse(r.timestamp);
    if (r.type === 'assistant') return { who: 'ai', text, at };
    return r.isCompactSummary || (r.origin && r.origin.kind !== 'human') ? null : byUser(unwrapPasted(text), at);
  },
  codex(r) {
    const p = r.payload;
    if (r.type !== 'response_item' || p?.type !== 'message' || !['assistant', 'user'].includes(p.role)) return null;
    const text = textOf(p.content, ['output_text', 'input_text']), at = Date.parse(r.timestamp);
    return p.role === 'user' ? byUser(text, at) : { who: 'ai', text, at };
  },
  agy(r) {
    if (r.type === 'USER_INPUT') return byUser(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(r.content)?.[1] ?? r.content, Date.parse(r.created_at));
    return r.source === 'MODEL' && r.type === 'PLANNER_RESPONSE' ? { who: 'ai', text: r.content, at: Date.parse(r.created_at) } : null;
  },
  kimi(r) {
    if (r.type === 'turn.prompt') return byUser(textOf(r.input, ['text']), r.time);
    const part = r.type === 'context.append_loop_event' && r.event?.type === 'content.part' ? r.event.part : null;
    return part?.type === 'text' ? { who: 'ai', text: part.text, at: r.time } : null;
  },
};

// One line of a session file -> { model, effort, done }, or null when it carries neither.
const READ_MODEL = {
  claude(r) {
    if (r.type !== 'assistant' || r.isSidechain || r.isMeta) return null;
    const model = cleanStr(r.message?.model);
    if (!model || /^<.*>$/.test(model)) return null;
    return { model, effort: cleanEffort(r.effort ?? r.perTurnEffort), done: true };
  },
  codex(r) {
    if (r.type !== 'turn_context' || !r.payload || typeof r.payload !== 'object') return null;
    const p = r.payload;
    const model = cleanStr(p.model) || null;
    const effort = cleanEffort(p.effort ?? p.reasoning_effort ?? p.collaboration_mode?.settings?.reasoning_effort);
    return model || effort ? { model, effort, done: true } : null;
  },
  agy(r, efforts) {
    if (r.type !== 'PLANNER_RESPONSE') return null;
    const raw = cleanStr(r.model);
    if (!raw) return null;
    const list = (efforts?.length ? efforts : DEFAULT_EFFORTS).filter((e) => /^[a-z0-9_-]+$/i.test(e));
    const matched = list.length ? new RegExp(`^(.*)-(${list.join('|')})$`, 'i').exec(raw) : null;
    const model = matched && matched[1] ? matched[1] : raw;
    const effort = cleanEffort(matched ? matched[2] : r.effort);
    return { model, effort, done: true };
  },
  kimi(r) {
    if ((r.type === 'config.update' || r.type === 'profile.bind') && (!r.agentId || r.agentId === 'main')) {
      const model = cleanStr(r.modelAlias) || null;
      const effort = cleanEffort(r.thinkingEffort);
      return model || effort ? { model, effort, done: Boolean(model && effort) } : null;
    }
    if (r.type === 'usage.record') {
      const model = cleanStr(r.model) || null;
      return model ? { model, effort: null, done: false } : null;
    }
    return null;
  },
};

function tail(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const all = fs.fstatSync(fd).size, take = Math.min(all, size), buffer = Buffer.alloc(take);
    fs.readSync(fd, buffer, 0, take, all - take);
    const lines = buffer.toString('utf8').split('\n');
    return { lines: take < all ? lines.slice(1) : lines, whole: take === all };
  } finally { fs.closeSync(fd); }
}

function head(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const all = fs.fstatSync(fd).size, take = Math.min(all, size), buffer = Buffer.alloc(take);
    fs.readSync(fd, buffer, 0, take, 0);
    const lines = buffer.toString('utf8').split('\n');
    return { lines: take < all ? lines.slice(0, -1) : lines, whole: take === all };
  } finally { fs.closeSync(fd); }
}

// Actual model and thinking effort recorded in the session file. Never falls back to config defaults.
export function sessionModel(client, file, { efforts } = {}) {
  const read = READ_MODEL[client];
  if (!read || !file || (client === 'agy' && /\.db$/i.test(file))) return { model: null, effort: null };
  try { if (!fs.statSync(file).isFile()) return { model: null, effort: null }; } catch { return { model: null, effort: null }; }
  let model = null, effort = null, reachedTop = false, settingTime = 0;
  const scan = (lines) => {
    for (let i = lines.length - 1; i >= 0; i--) {
      let info = null;
      try {
        const row = JSON.parse(lines[i]);
        info = read(row, efforts);
        if (client === 'kimi' && info && row.type !== 'usage.record' && Number.isFinite(row.time))
          settingTime = Math.max(settingTime, row.time);
      } catch { continue; }
      if (!info) continue;
      if (!model && info.model) model = info.model;
      if (!effort && info.effort) effort = info.effort;
      if (info.done || (model && effort)) return true;
    }
    return false;
  };
  for (const size of STEPS) {
    model = null; effort = null;
    const { lines, whole } = tail(file, size);
    reachedTop = whole;
    if (scan(lines) || whole) break;
  }
  // Kimi writes initial profile.bind near the start of wire.jsonl; check head if a huge file lacked a later config.update.
  if (client === 'kimi' && !reachedTop && (!model || !effort)) {
    scan(head(file, 1 << 17).lines);
  }
  if (client === 'kimi') {
    const runtime = kimiRequest(file, settingTime);
    if (runtime && (!model || runtime.model === model)) return runtime;
  }
  return { model, effort };
}

const plain = (s) => s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]+/g, '').replace(/^\s*(?:#+|>|[-•]|\d+[.、)])\s*/, '').trim();

// What it said, and the question it ended on if it ended on one. `ask` is always its own words.
export function digest(text) {
  const lines = text.replace(/```[\s\S]*?(```|$)/g, '\n').split('\n').filter((l) => !/^\s*(=+.*=+|[-*_]{3,}|\|.*)\s*$/.test(l)).map(plain).filter(Boolean);
  if (!lines.length) return null;
  const ending = lines.slice(-3).join('\n').match(/[^。！!？?\n]*[？?](?=[^\w]|$)/g);
  return { said: lines[0].slice(0, 200), ask: ending ? ending.at(-1).trim().slice(0, 200) : '' };
}

export function lastReply(client, file) {
  const read = READ[client];
  if (!read) return null;
  for (const size of STEPS) {
    const { lines, whole } = tail(file, size);
    let answered = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      let talk = null;
      try { talk = lines[i].trim() ? read(JSON.parse(lines[i])) : null; } catch { continue; }
      if (!talk?.text?.trim?.()) continue;
      if (talk.who === 'user') { answered = true; continue; }
      const d = digest(talk.text);
      if (d) return { said: d.said, ask: answered ? '' : d.ask, at: Number.isFinite(talk.at) ? talk.at : null, answered };
    }
    if (whole) return null;
  }
  return null;
}

// The last turns, oldest first: what the user said, and everything the AI said until the user spoke again.
export function talk(client, file, want = 4) {
  const read = READ[client];
  if (!read) return [];
  let turns = [];
  for (const size of STEPS) {
    const { lines, whole } = tail(file, size);
    turns = [];
    for (const line of lines) {
      let t = null;
      try { t = line.trim() ? read(JSON.parse(line)) : null; } catch { continue; }
      if (!t?.text?.trim?.()) continue;
      const open = turns.at(-1);
      if (t.who === 'ai') { if (open) open.says.push({ text: t.text.slice(0, 20000), at: t.at || null }); continue; }
      const asked = { text: t.text.slice(0, 4000), at: t.at || null };
      // Several messages sent in a row belong to one turn.
      if (open && !open.says.length) open.asked.push(asked);
      else turns.push({ asked: [asked], says: [] });
    }
    if (whole || turns.length >= want) break;
  }
  return turns.slice(-want).map((t) => ({ asked: t.asked, says: t.says.slice(-8) }));
}

if (import.meta.main) {
  const [client, session] = process.argv.slice(2);
  const { sessionOwner } = await import(pathToFileURL(shared('bin/agents-registry.mjs')));
  const found = sessionOwner(client, session);
  console.log(JSON.stringify({ turns: found ? talk(client, found.file) : [] }));
}
