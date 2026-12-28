// agy 启动参数里的模型：分发（dispatch_window）和交接（auto_handoff）共用。
// agy 的 --model 只认 `agy models` 里的 id 或显示名；带档位的（型号-high）不能再加 --effort，
// 不带档位的型号族（型号）配 --effort。传错时 -p 会报错，但交互模式不报错，静默改用
// settings.json 里上次选的模型——2026-12-01 有一次传了「Gemini 4 Neon」+ --effort high，子窗口就跑成了
// Claude Opus 5.5，撞上 Claude 额度。所以开窗前先在这里换成 agy 认的写法，认不出就报错不开窗。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { account, client, defaultAccount, agyCacheDir } from '../../../bin/agents-registry.mjs';
import { launcherCommand } from '../../../lib/settings.mjs';

// 号池按「Gemini Models」组计 agy 额度，没指定模型就用总登记里的默认族（Gemini），不吃 settings.json 里上次的选择（可能是 Claude）
// 没装 agy 的机器上名单里没有它，导入本文件的派窗和续窗不能因此起不来
const { defaultModel: AGY_DEFAULT_FAMILY, efforts: ORDER = ['low', 'medium', 'high'] } = client('agy')?.capabilities ?? {};
const LEVEL_SUFFIX = new RegExp(`^(.*)-(${ORDER.join('|')})$`);
export const splitAgyModel = (id) => id.match(LEVEL_SUFFIX);
// 显示名「Claude Opus 5.5 (Medium)」和 id「claude-opus-5-5-medium」按同一规则比
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// accountArgs：第二个号要带的目录参数，默认号没有。
const TTL = 45 * 60_000;
export function listAgyCatalog(accountArgs = [], { requested, effort, now = Date.now, cacheDir = agyCacheDir, run = spawnSync } = {}) {
  const [file, argv, options] = launcherCommand(account(defaultAccount('agy')).launcher, [...accountArgs, 'models'], { name: 'agy' });
  // 默认账号目录决定缓存根，启动参数含其它账号的目录。缺型号、档位或缓存不可读都重新查。
  let cache;
  try {
    const key = createHash('sha256').update(JSON.stringify([file, argv, accountArgs])).digest('hex');
    cache = path.join(cacheDir(), 'models-' + key + '.json');
    const { at, rows } = JSON.parse(fs.readFileSync(cache, 'utf8'));
    const age = now() - at;
    if (Number.isSafeInteger(at) && age >= 0 && age < TTL && Array.isArray(rows) && rows.length &&
        rows.every(row => Array.isArray(row) && row.every(v => typeof v === 'string') && /^[a-z0-9][a-z0-9.-]*$/.test(row[0] || ''))) {
      const resolved = resolveAgyModel(requested, effort, { catalog: rows });
      const level = effort || splitAgyModel(slug(requested))?.[2];
      if (!level || resolved.effort === level) return rows;
    }
  } catch { /* 缓存不是启动依据，现场重查 */ }
  const r = run(file, argv, { encoding: 'utf8', windowsHide: true, timeout: 60000, ...options });
  const rows = String(r.stdout || '').split(/\r?\n/).map(l => l.split('\t').map(s=>s.trim()))
    .filter(([id]) => /^[a-z0-9][a-z0-9.-]*$/.test(id));
  if (!rows.length || r.status!==0) throw new Error(`agy models 读不到模型列表：${String(r.stderr || r.error?.message || '').trim().slice(0, 200)}`);
  if (cache) {
    const tmp = cache + '.' + randomUUID();
    try {
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ at: now(), rows }), { flag: 'wx' });
      fs.renameSync(tmp, cache);
    } catch { try { fs.unlinkSync(tmp); } catch {} }
  }
  return rows;
}
export const listAgyModels = accountArgs => listAgyCatalog(accountArgs).map(([id])=>id);

// 开窗后核对：状态快照里记的是显示名（或 id），按同一份目录换回 id 再比型号和档位。
// 目录里没有、或显示名对上多个时，只认和要开的 id 字面一致的。
export function agyModelMatches(observed, { model, effort }, catalog) {
  const name = slug(observed.model);
  const labelled = catalog.filter(([, label]) => label && slug(label) === name);
  const actual = catalog.find(([id]) => slug(id) === name)?.[0] ?? (labelled.length === 1 ? labelled[0][0] : name);
  const [, family, level] = splitAgyModel(actual) ?? [];
  if (effort && observed.effort && observed.effort !== effort) return false;
  return slug(actual) === slug(model) || Boolean(family && slug(family) === slug(model) && (!effort || level === effort));
}

// requested：id、显示名或型号族，可空；effort：想要的档位，可空。
// 返回 { model, effort, args }：effort 是实际用的档位（型号不支持就降到它有的最近一档）。
export function resolveAgyModel(requested, effort, { accountArgs, ids, catalog = ids?.map(id=>[id]) ?? listAgyCatalog(accountArgs, { requested, effort }) } = {}) {
  // The native status snapshot can contain a display name unrelated to the
  // slug of its ID. Resolve only unique names from the selected account.
  const matches = catalog.filter(([, label])=>label && slug(label)===slug(requested));
  if (matches.length>1) throw Error('agy 模型显示名不唯一，请使用原生 ID');
  if (matches.length===1 && !catalog.some(([id])=>slug(id)===slug(requested))) requested=matches[0][0];
  ids=catalog.map(([id])=>id);
  const families = new Map();
  for (const id of ids) {
    const m = id.match(LEVEL_SUFFIX);
    const fam = m ? m[1] : id;
    if (!families.has(slug(fam))) families.set(slug(fam), { id: fam, levels: [] });
    if (m) families.get(slug(fam)).levels.push(m[2]);
  }
  let fam = slug(requested || AGY_DEFAULT_FAMILY);
  let level = effort || null;
  if (!families.has(fam)) {
    const m = fam.match(LEVEL_SUFFIX);
    if (!m || !families.has(m[1])) {
      throw new Error(`agy 不认模型「${requested}」。可用：${[...families.values()].map((f) => f.id).join('、')}`);
    }
    fam = m[1];
    level = level || m[2]; // 参数里显式的 --effort 优先于型号自带的档位
  }
  const { id, levels } = families.get(fam);
  if (!level || !levels.length) return { model: id, effort: null, args: ['--model', id] };
  if (!levels.includes(level)) {
    const want = ORDER.indexOf(level);
    const lower = levels.filter((l) => ORDER.indexOf(l) <= want).sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a));
    level = lower[0] || levels.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))[0];
  }
  return { model: id, effort: level, args: ['--model', id, '--effort', level] };
}
