// 安装锁定版本的 Paseo：node scheduler/install-paseo.mjs [--root 目录]，不写装到管家配置的 scheduler.paseoRoot
// 先装到暂存目录，去掉绕路和会往外写的部分，再改名成版本目录。已装好的版本不重下，只按现在的规则再清一遍，结果和重装一样。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../src/config.mjs';

const SRC = path.join(import.meta.dirname, 'paseo');
export const PASEO_VERSION = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8')).dependencies['@getpaseo/cli'];
const SERVER = 'node_modules/@getpaseo/server/';

// 自带插件的名单写死在这个文件里，不受插件开关管。名单清空、插件目录删掉，两样都做才不会加载也不会报错。
const PLUGIN_LIST = SERVER + 'dist/server/server/plugins/builtin/index.js', LIST = /export const builtinPlugins = \[[^\]]*\];/, EMPTY = 'export const builtinPlugins = [];';

// 必须去掉的：自带 Claude（绕过线路锁）、全部自带插件（含隧道和直连官方的额度查询）、自带技能（启动时会往各家技能目录更新）
export function forbidden(root) {
  const hits = [];
  const modules = path.join(root, 'node_modules');
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  for (const n of list(path.join(modules, '@anthropic-ai'))) {
    if (!n.startsWith('claude-agent-sdk-')) continue;
    for (const f of list(path.join(modules, '@anthropic-ai', n))) if (/^claude(\.exe)?$/i.test(f)) hits.push(path.join(modules, '@anthropic-ai', n, f));
  }
  const walk = (dir, depth) => {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      if (!e.isDirectory() || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (path.basename(dir) === 'builtin-plugins' || e.name.endsWith('-usage-source') || (e.name === 'skills' && fs.readdirSync(p).length)) hits.push(p);
      else if (depth) walk(p, depth - 1);
    }
  };
  walk(path.join(root, SERVER), 4);
  const file = path.join(root, PLUGIN_LIST);
  if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(EMPTY)) hits.push(file);
  return hits;
}

export function strip(root) {
  const hits = forbidden(root);
  for (const p of hits) {
    if (p !== path.join(root, PLUGIN_LIST)) { fs.rmSync(p, { recursive: true, force: true }); continue; }
    const text = fs.readFileSync(p, 'utf8');
    if (text.match(new RegExp(LIST, 'g'))?.length !== 1) throw new Error('自带插件名单的写法变了，先核对再改安装脚本：' + p);
    fs.writeFileSync(p, text.replace(LIST, EMPTY));
  }
  const left = forbidden(root);
  if (left.length) throw new Error('没去干净：' + left.join('、'));
  return hits.map((p) => path.relative(root, p).replaceAll('\\', '/')).sort();
}

export function install(root) {
  const target = path.join(root, PASEO_VERSION), stage = path.join(root, `.staging-${PASEO_VERSION}`);
  const note = path.join(target, 'install.json');
  if (fs.existsSync(note)) {
    const more = strip(target), old = JSON.parse(fs.readFileSync(note, 'utf8'));
    if (more.length) {
      // 内容变了，要重新过检查才能正式启动
      fs.rmSync(path.join(target, 'verified.json'), { force: true });
      fs.writeFileSync(note, JSON.stringify({ ...old, removed: [...new Set([...old.removed, ...more])].sort(), at: new Date().toISOString() }, null, 2));
    }
    console.log(`已装好：${target}，${more.length ? `这次又去掉 ${more.length} 处：\n${more.join('\n')}\n要重跑 check-paseo.mjs` : '没有要再去掉的'}`);
    return target;
  }
  if (fs.existsSync(target)) throw new Error(`${target} 已存在但不是完整安装，先核对再处理`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(SRC, f), path.join(stage, f));
  const cache = loadConfig().scheduler.npmCache;
  const r = spawnSync('npm ci --ignore-scripts --no-audit --no-fund --registry https://registry.npmjs.org' + (cache ? ` --cache "${cache}"` : ''),
    { cwd: stage, shell: true, stdio: 'inherit', windowsHide: true });
  if (r.status !== 0) throw new Error('npm 安装失败');
  const removed = strip(stage);
  const version = JSON.parse(fs.readFileSync(path.join(stage, SERVER, 'package.json'), 'utf8')).version;
  if (version !== PASEO_VERSION) throw new Error(`装到的版本是 ${version}，不是 ${PASEO_VERSION}`);
  fs.writeFileSync(path.join(stage, 'install.json'), JSON.stringify({ version, removed, at: new Date().toISOString() }, null, 2));
  fs.renameSync(stage, target);
  console.log(`装好：${target}，去掉 ${removed.length} 处：\n` + removed.join('\n'));
  return target;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const i = process.argv.indexOf('--root');
  install(i > 0 ? path.resolve(process.argv[i + 1]) : loadConfig().scheduler.paseoRoot);
}
