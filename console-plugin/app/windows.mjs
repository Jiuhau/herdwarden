// 工作台的窗口图：读关系快照与互发协作流水、读一个窗口最近几句对话、切到某个 Herdr 标签。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, sharedFile } from './settings.mjs';
import { isObject, run, UserError } from './util.mjs';

const PANE_ID_RE = /^w[0-9a-zA-Z]+:p[0-9a-zA-Z]+$/;
const TAB_ID_RE = /^w[0-9a-zA-Z]+:t[0-9a-zA-Z]+$/;
const PAINT_MAP_RE = /^\s*(?:window\.)?paintMap\s*\(([\s\S]*)\)\s*;?\s*$/;
const failed = (error, message) => ({ ok: false, error, message });

const script = (name) => path.join(ROOT, 'window', name);

function readCollab(settings) {
  try {
    if (typeof settings?.tellActivity === 'function') {
      const data = settings.tellActivity({ limit: 80 });
      return {
        tells: Array.isArray(data?.tells) ? data.tells : [],
        pending: Array.isArray(data?.pending) ? data.pending : [],
      };
    }
  } catch {}
  return { tells: [], pending: [] };
}

/** 窗口关系的缓存文件在哪：和发布它的公共脚本说的一致。 */
export async function cacheFile(settings) {
  if (settings.windowMap) return settings.windowMap;
  try {
    const { page } = await import(pathToFileURL(sharedFile(settings.agents, settings.manager, 'mcp/window-dispatch/window-map.mjs')).href);
    return path.join(path.dirname(page), 'data', 'windows.js');
  } catch { return null; }
}

export async function readWindowMap(settings, { live = false } = {}) {
  const collab = readCollab(settings);
  if (live && settings.liveWindows) {
    try {
      const herdr = settings.herdr();
      const done = await run(process.execPath, [script('window-live.mjs'), '--snapshot'], { timeout: 18_000, env: herdr.env });
      const fresh = done.code ? null : JSON.parse(done.stdout);
      if (isObject(fresh) && Array.isArray(fresh.items) && Number.isInteger(fresh.at)) return { ok: true, payload: fresh, collab, source: 'live' };
    } catch {} // 实时读不到就退回缓存
  }
  const file = await cacheFile(settings);
  if (!file || !fs.existsSync(file)) return failed('missing', '窗口关系数据尚未生成或暂时无法读取，发布后会自动显示。');
  let raw, mtime;
  try {
    mtime = fs.statSync(file).mtimeMs / 1000;
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch { return failed('read_error', '暂时无法读取窗口关系数据文件，稍后将自动重试。'); }
  const matched = PAINT_MAP_RE.exec(raw);
  let payload;
  try { payload = JSON.parse(matched ? matched[1] : raw.trim()); } catch { return failed('invalid', '窗口关系数据正在写入或格式无效，稍后将自动重试。'); }
  if (!isObject(payload) || !Array.isArray(payload.items)) return failed('invalid', '窗口关系数据结构异常，稍后将自动重试。');
  return { ok: true, payload, collab, source: 'cache', mtime };
}

/** 一个窗口最近几句话，直接取自那个 AI 自己的会话文件。 */
export async function readWindowTalk(client, session) {
  if (!['claude', 'codex', 'agy', 'kimi'].includes(client) || typeof session !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session)) {
    throw new UserError('认不出这个窗口的会话');
  }
  try {
    const done = await run(process.execPath, ['--no-warnings', script('window-last.mjs'), client, session], { timeout: 15_000 });
    if (done.code) throw new Error('读不到');
    const { turns } = JSON.parse(done.stdout);
    if (turns === undefined) throw new Error('读不到');
    return { ok: true, turns };
  } catch { throw new UserError('这个窗口的对话现在读不到'); }
}

const tabOf = (value) => {
  for (const id of [value?.tab_id, value?.tabId, value?.pane?.tab_id, value?.result?.tab_id, value?.result?.pane?.tab_id]) {
    if (typeof id === 'string' && TAB_ID_RE.test(id.trim())) return id.trim();
  }
  return null;
};

export async function focusWindow(settings, paneId) {
  if (typeof paneId !== 'string' || !PANE_ID_RE.test(paneId.trim())) throw new UserError('无效的面板号');
  const pane = paneId.trim(), herdr = settings.herdr();
  const call = (args) => run(herdr.bin, [...herdr.prefix, ...args], { timeout: 6000, env: herdr.env });
  let got;
  try { got = await call(['pane', 'get', pane]); } catch { throw new UserError('无法连接 Herdr，请确认 Herdr 正在运行'); }
  let tab = null;
  if (!got.code && got.stdout) {
    let parsed = null;
    try { parsed = JSON.parse(got.stdout); } catch {}
    tab = tabOf(parsed);
  }
  if (!tab) {
    // Herdr 没给全时看一眼缓存的窗口清单
    const map = await readWindowMap(settings);
    const item = map.ok ? map.payload.items.find((i) => isObject(i) && i.id === pane) : null;
    if (item) tab = tabOf(item);
  }
  if (!tab) throw new UserError('窗口已关闭或无法跳转');
  let focused;
  try { focused = await call(['tab', 'focus', tab]); } catch { throw new UserError('窗口已关闭或无法跳转'); }
  if (focused.code) throw new UserError('窗口已关闭或无法跳转');
  return { ok: true, paneId: pane, tabId: tab, foregrounded: false };
}
