import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { HANDOFF_ROOT, sameWindow } from '../../bin/window-identity.mjs';
import { createReportStore, reportDirectory, inOnePass, probeWindow, runtimeHerdr } from '../../hooks/dispatch-reports.mjs';
import { controlFile, readState } from '../../bin/dispatch-control-state.mjs';
import { createHandoffLinks } from '../../skills/handoff/scripts/handoff-links.mjs';

export const requestsRoot = path.join(HANDOFF_ROOT, '.dispatch-requests');
const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const interests = actor => path.join(HANDOFF_ROOT, '.dispatch-mcp-owners',
  hash([actor.client,actor.paneId,actor.sessionId]));

export function rememberTask(actor, task) {
  if (!task || !path.isAbsolute(task)) return;
  const dir = interests(actor);
  fs.mkdirSync(dir, {recursive:true});
  const file = path.join(dir, hash(path.resolve(task).toLowerCase()) + '.json');
  if (fs.existsSync(file)) return;
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify({task}), {flag:'wx'});
    fs.linkSync(temp, file);
  } catch (e) { if (e.code !== 'EEXIST') throw e; }
  finally { fs.rmSync(temp, {force:true}); }
}

// 只用于决定何时重新核验。空闲时不解析归属、不访问 Herdr。
function revision(file) {
  const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return s ? [s.ino, s.mtimeNs, s.ctimeNs, s.size].join(':') : '-';
}
export function reportStamp(actor, tasks) {
  const files = [requestsRoot, path.dirname(interests(actor)), interests(actor)];
  for (const task of tasks) {
    const dir = reportDirectory(task);
    files.push(controlFile(task), ...['binding.json','records','notices','model-receipts'].map(n => path.join(dir,n)));
  }
  return files.map(revision).join('|');
}

// 只缓存发现任务的线索，归属、回传约定和取件状态每次重新核对。
// 原地覆盖不会改变父目录时间，因此还要看文件自身。根目录变化时重列并淘汰已删项。
let index;
function* requests(root) {
  const version = revision(root);
  if (index?.root !== root || index.version !== version) {
    const entries = new Map();
    if (version !== '-') for (const item of fs.readdirSync(root, {withFileTypes:true})) {
      if (item.isDirectory()) entries.set(item.name, index?.root === root && index.entries.get(item.name) || {});
    }
    index = {root, version, entries};
  }
  for (const [name, entry] of index.entries) {
    const dir = path.join(root,name), file = path.join(dir,'request.json');
    const key = revision(dir) + '/' + revision(file);
    if (key !== entry.key) {
      try {
        const {owner, task} = JSON.parse(fs.readFileSync(file,'utf8'));
        Object.assign(entry, {key, record:{owner,task}});
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        Object.assign(entry, {key, record:null});
      }
    }
    if (entry.record) yield entry.record;
  }
}

/** 本窗开出去、约定了回传、结果还没取走的独立窗口任务。 */
export function openTasks(actor, { root = requestsRoot, store = createReportStore(), links = createHandoffLinks() } = {}) {
  const tasks = new Set();
  // Use predecessor IDs for discovery only. ownerOf below still checks the live
  // successor and the old pane's departure before granting any access.
  const origins=[actor];
  for (let i=0; i<origins.length; i++) {
    const w=origins[i], before=links.find(w.sessionId).filter(e=>e.closes && e.role!=='child' && sameWindow(e.to,w));
    for (const e of before) if (!origins.some(o=>sameWindow(o,e.from))) origins.push(e.from);
    const dir=interests(w);
    if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) {
      if (/^[a-f0-9]{64}\.json$/.test(name)) tasks.add(JSON.parse(fs.readFileSync(path.join(dir, name),'utf8')).task);
    }
  }
  for (const record of requests(root)) {
    if (origins.some(w=>sameWindow(record.owner,w))) tasks.add(record.task);
  }
  const open = () => [...tasks].filter(task => {
    if (!task || !path.isAbsolute(task)) return false;
    const binding = store.binding(task);
    if (!binding?.returnReporter || !sameWindow(store.ownerOf(binding),actor)) return false;
    const done = readState(task,'final-report');
    return !done || !store.wasTaken(task,done.id);
  });
  return inOnePass(store, open);
}

export function pendingEvents(actor, { store = createReportStore(), tasks = openTasks(actor, {store}),
  probe = w => probeWindow(w, runtimeHerdr(), { strict: true }) } = {}) {
  if (!actor?.sessionId || !tasks.length || probe(actor) !== 'live') return [];
  const events = [];
  const collect = () => { for (const task of tasks) {
    const binding = store.binding(task);
    if (!binding || !sameWindow(store.ownerOf(binding), actor)) continue;
    const records = store.list(task, { ...actor, verified: true }, () => 'live', {includeConsumed: true, withNotices: true});
    for (const record of records) {
      if (!record.quiet && !store.wasTaken(task, record.id)) events.push({ type: 'report', id: record.id, task });
    }
  } };
  inOnePass(store, collect);
  return events;
}
