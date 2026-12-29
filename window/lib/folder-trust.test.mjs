import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { sandboxRegistry } from '../bin/agents-registry.fixture.mjs';
import { accountHome, agyDataDir } from '../bin/agents-registry.mjs';
import { KEYS, readSettings, settingsFile } from './settings.mjs';
import { carryTrust, gitRoot } from './folder-trust.mjs';

const slash = (dir) => dir.replaceAll('\\', '/');

function setup(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const { data } = sandboxRegistry(home);
  const homeOf = (id) => accountHome(data.accounts.find((a) => a.id === id), { home });
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  // 每家两个账号：名单里不够两个的照第一个复制一份。
  const pair = (kind) => {
    const all = data.accounts.filter((a) => a.client === kind);
    if (all.length < 2) {
      const extra = { ...all[0], id: `extra-${kind}`, home: slash(path.join(home, `extra-${kind}`)), args: [], env: {} };
      data.accounts.push(extra);
      all.push(extra);
    }
    for (const item of all) fs.mkdirSync(homeOf(item.id), { recursive: true });
    return [all[0].id, all[1].id];
  };
  const dir = (name) => { const full = path.join(base, name); fs.mkdirSync(full, { recursive: true }); return full; };
  const run = (kind, accountId, target, extra = {}) => carryTrust({ kind, accountId, dir: target, registry: data, home, projects: null, ...extra });
  return { base, home, data, homeOf, put, pair, dir, run };
}

const FILES = {
  claude: {
    file: (home) => path.join(home, '.claude.json'),
    trusted: (dir) => JSON.stringify({ numStartups: 3, projects: { [slash(dir)]: { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true } } }),
    blank: () => JSON.stringify({ numStartups: 7, projects: { 'X:/other': { allowedTools: ['Read'], hasTrustDialogAccepted: false } } }),
  },
  codex: {
    file: (home) => path.join(home, 'config.toml'),
    trusted: (dir) => `[projects.'${dir}']\ntrust_level = "trusted"\n`,
    blank: () => 'model = "keep"\n\n[mcp_servers.x]\ncommand = "y"\n',
  },
  agy: {
    file: (home) => path.join(agyDataDir(home), 'settings.json'),
    trusted: (dir) => JSON.stringify({ trustedWorkspaces: [dir] }),
    blank: () => JSON.stringify({ model: 'keep', trustedWorkspaces: ['X:\\other'] }),
  },
};

test('跑测试的地方不算在哪个仓库里，不管工作树放在哪', () => {
  const root = gitRoot(os.tmpdir());
  assert.ok(root === null || root.toLowerCase() === os.homedir().toLowerCase(), root);
});

for (const [kind, spec] of Object.entries(FILES)) {
  test(`${kind}：本来信任、别的账号带过来、没依据不带`, (t) => {
    const f = setup(t), [a, b] = f.pair(kind), work = f.dir('work'), target = spec.file(f.homeOf(b));
    f.put(target, spec.blank());
    assert.equal(f.run(kind, b, work).state, 'none');
    assert.equal(fs.readFileSync(target, 'utf8'), spec.blank());

    f.put(spec.file(f.homeOf(a)), spec.trusted(work));
    const before = fs.readFileSync(target, 'utf8');
    assert.equal(f.run(kind, b, work, { write: false }).state, 'carried');
    assert.equal(fs.readFileSync(target, 'utf8'), before);
    assert.equal(f.run(kind, b, work).state, 'carried');
    assert.equal(f.run(kind, b, work).state, 'already');
    assert.equal(f.run(kind, a, work).state, 'already');
    const after = fs.readFileSync(target, 'utf8');
    if (kind === 'claude') {
      const config = JSON.parse(after);
      assert.equal(config.numStartups, 7);
      assert.deepEqual(config.projects['X:/other'], { allowedTools: ['Read'], hasTrustDialogAccepted: false });
      assert.equal(config.projects[slash(work)].hasTrustDialogAccepted, true);
      assert.equal(config.projects[slash(work)].hasClaudeMdExternalIncludesApproved, true);
      assert.equal(config.projects[slash(work)].hasClaudeMdExternalIncludesWarningShown, true);
      assert.equal(Object.keys(config.projects).length, 2);
    } else if (kind === 'codex') {
      assert.ok(after.startsWith(before));
      assert.equal(after.slice(before.length), `\n[projects.'${work}']\ntrust_level = "trusted"\n`);
    } else {
      assert.deepEqual(JSON.parse(after), { model: 'keep', trustedWorkspaces: ['X:\\other', work] });
    }
  });
}

test('kimi：记录文件名和客户端一致，带过去只多一个文件', (t) => {
  const f = setup(t), [a, b] = f.pair('kimi'), work = f.dir('My Work');
  const name = `wd_my-work_${createHash('sha256').update(slash(work).toLowerCase()).digest('hex').slice(0, 12)}`;
  assert.equal(f.run('kimi', b, work).state, 'none');
  assert.equal(fs.existsSync(path.join(f.homeOf(b), 'workspace-trust')), false);
  f.put(path.join(f.homeOf(a), 'workspace-trust', name), JSON.stringify({ root: slash(work), trustedAt: 1 }));
  assert.equal(f.run('kimi', b, work).state, 'carried');
  assert.deepEqual(fs.readdirSync(path.join(f.homeOf(b), 'workspace-trust')), [name]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.homeOf(b), 'workspace-trust', name), 'utf8')).root, slash(work));
  assert.equal(f.run('kimi', b, work).state, 'already');
});

test('父目录被信任不算依据；项目目录和用户指定算；主目录永远不写', (t) => {
  const f = setup(t), [a, b] = f.pair('claude'), child = f.dir(path.join('projects', 'app')), target = path.join(f.homeOf(b), '.claude.json');
  f.put(target, JSON.stringify({ projects: {} }));
  f.put(path.join(f.homeOf(a), '.claude.json'), JSON.stringify({ projects: { [slash(path.join(f.base, 'projects'))]: { hasTrustDialogAccepted: true },
    [slash(f.home)]: { hasTrustDialogAccepted: true } } }));
  assert.equal(f.run('claude', b, child).state, 'none');
  assert.equal(f.run('claude', b, f.home).state, 'none');
  assert.equal(f.run('claude', b, f.home, { userDirs: [f.home] }).state, 'none');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { projects: {} });
  assert.equal(f.run('claude', b, f.dir('projects/app/deep'), { projects: path.join(f.base, 'projects') }).state, 'none');
  assert.equal(f.run('claude', b, child, { projects: path.join(f.base, 'projects') }).basis, '项目目录');
  assert.equal(f.run('claude', b, f.dir('elsewhere'), { userDirs: [path.join(f.base, 'elsewhere')] }).basis, '用户本次指定');
});

test('工作树按主仓库认：claude 写精确工作树并预批准外部引用，同时补齐主仓库信任', (t) => {
  const f = setup(t), [a, b] = f.pair('claude'), repo = f.dir(path.join('projects', 'app'));
  const tree = f.dir(path.join('projects', 'app', '.worktrees', 'fix'));
  const gitdir = path.join(repo, '.git', 'worktrees', 'fix');
  f.put(path.join(gitdir, 'commondir'), '../..\n');
  f.put(path.join(tree, '.git'), `gitdir: ${gitdir}\n`);
  assert.equal(gitRoot(tree), repo);
  const target = path.join(f.homeOf(b), '.claude.json');
  f.put(target, JSON.stringify({ projects: {} }));
  f.put(path.join(f.homeOf(a), '.claude.json'), JSON.stringify({ projects: {} }));
  const result = f.run('claude', b, tree, { projects: path.join(f.base, 'projects') });
  assert.equal(result.state, 'carried');
  assert.equal(result.dir, tree);
  const saved = JSON.parse(fs.readFileSync(target, 'utf8')).projects;
  assert.deepEqual(Object.keys(saved).sort(), [slash(repo), slash(tree)].sort());
  assert.equal(saved[slash(tree)].hasTrustDialogAccepted, true);
  assert.equal(saved[slash(tree)].hasClaudeMdExternalIncludesApproved, true);
  assert.equal(saved[slash(tree)].hasClaudeMdExternalIncludesWarningShown, true);
  assert.equal(saved[slash(repo)].hasTrustDialogAccepted, true);
  assert.equal(f.run('claude', b, tree, { projects: path.join(f.base, 'projects') }).state, 'already');
});

test('Claude 精确工作树已有信任但未批外部引用会补写；用户明确拒绝外部引用时绝不覆盖', (t) => {
  const f = setup(t), [a] = f.pair('claude'), repo = f.dir(path.join('projects', 'app'));
  const tree = f.dir(path.join('projects', 'app', '.worktrees', 'mc'));
  const deniedTree = f.dir(path.join('projects', 'app', '.worktrees', 'declined'));
  for (const [sub, name] of [[tree, 'mc'], [deniedTree, 'declined']]) {
    const gitdir = path.join(repo, '.git', 'worktrees', name);
    f.put(path.join(gitdir, 'commondir'), '../..\n');
    f.put(path.join(sub, '.git'), `gitdir: ${gitdir}\n`);
  }
  const file = path.join(f.homeOf(a), '.claude.json');
  f.put(file, JSON.stringify({
    projects: {
      [slash(repo)]: { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true, hasClaudeMdExternalIncludesWarningShown: true },
      [slash(tree)]: { allowedTools: ['Read'], hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: false },
      [slash(deniedTree)]: { hasTrustDialogAccepted: false, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true },
    },
  }));
  // 未弹过外部引用警告的受信任工作树：必须补写批准，不留给启动弹窗卡住
  const upgraded = f.run('claude', a, tree);
  assert.equal(upgraded.state, 'carried');
  assert.equal(upgraded.dir, tree);
  const after1 = JSON.parse(fs.readFileSync(file, 'utf8')).projects[slash(tree)];
  assert.deepEqual(after1.allowedTools, ['Read']);
  assert.equal(after1.hasClaudeMdExternalIncludesApproved, true);
  assert.equal(after1.hasClaudeMdExternalIncludesWarningShown, true);
  assert.equal(f.run('claude', a, tree).state, 'already');
  // 曾明确点过 No（WarningShown=true && Approved=false）：信任补齐时保留拒绝状态，绝不强改回 true
  const kept = f.run('claude', a, deniedTree);
  assert.equal(kept.state, 'carried');
  const after2 = JSON.parse(fs.readFileSync(file, 'utf8')).projects[slash(deniedTree)];
  assert.equal(after2.hasTrustDialogAccepted, true);
  assert.equal(after2.hasClaudeMdExternalIncludesApproved, false);
  assert.equal(after2.hasClaudeMdExternalIncludesWarningShown, true);
  assert.equal(f.run('claude', a, deniedTree).state, 'already');
});

test('Codex 已有同名项目段但缺 trust_level 时在原段补写，不追加重复表头', (t) => {
  const f = setup(t), [a, b] = f.pair('codex'), work = f.dir('work');
  const target = path.join(f.homeOf(b), 'config.toml');
  f.put(target, `model = "keep"\n\n[projects.'${work}']\nmodel = "o3"\n\n[mcp_servers.x]\ncommand = "y"\n`);
  f.put(path.join(f.homeOf(a), 'config.toml'), FILES.codex.trusted(work));
  assert.equal(f.run('codex', b, work).state, 'carried');
  assert.equal(f.run('codex', b, work).state, 'already');
  const saved = fs.readFileSync(target, 'utf8');
  assert.equal(saved.match(/\[projects\./g)?.length, 1);
  assert.match(saved, /trust_level = "trusted"/);
  assert.match(saved, /model = "o3"/);
});

test('codex 明确标为不信任的不动，也不从它那里带', (t) => {
  const f = setup(t), [a, b] = f.pair('codex'), work = f.dir('work');
  const target = path.join(f.homeOf(b), 'config.toml'), denied = `[projects.'${work}']\ntrust_level = "untrusted"\n`;
  f.put(target, denied);
  f.put(path.join(f.homeOf(a), 'config.toml'), FILES.codex.trusted(work));
  assert.equal(f.run('codex', b, work).state, 'none');
  assert.equal(f.run('codex', b, work, { userDirs: [work] }).state, 'none');
  assert.equal(fs.readFileSync(target, 'utf8'), denied);
});

test('设置文件是链接时写到它指的真实文件，链接还是链接', (t) => {
  for (const kind of ['claude', 'codex', 'agy']) {
    const f = setup(t), [a, b] = f.pair(kind), work = f.dir('work'), spec = FILES[kind];
    f.put(spec.file(f.homeOf(a)), spec.trusted(work));
    const link = spec.file(f.homeOf(b)), target = path.join(f.base, 'dotfiles', kind);
    f.put(target, spec.blank());
    fs.mkdirSync(path.dirname(link), { recursive: true });
    let real = true;
    try { fs.symlinkSync(target, link, 'file'); }
    catch (e) {
      // 没开开发者模式建不了文件链接：拿一个同内容的普通文件顶替，让系统说它指向 target
      if (e.code !== 'EPERM') throw e;
      real = false;
      f.put(link, spec.blank());
      const readlink = fs.readlinkSync;
      t.mock.method(fs, 'readlinkSync', (file, ...rest) => (file === link ? target : readlink(file, ...rest)));
    }
    assert.equal(f.run(kind, b, work).state, 'carried');
    assert.notEqual(fs.readFileSync(target, 'utf8'), spec.blank());
    if (real) assert.ok(fs.lstatSync(link).isSymbolicLink());
    else assert.equal(fs.readFileSync(link, 'utf8'), spec.blank());
  }
});

test('默认信任开关只接受布尔值，缺省关闭', t => {
  const f = setup(t);
  const env = { ...process.env, HERDWARDEN_HOME: f.home };
  assert.ok(KEYS.includes('trustAllFolders'));
  assert.equal(readSettings(env).trustAllFolders, false);
  for (const value of [true, false, null, 1, 'true']) {
    f.put(settingsFile(env), JSON.stringify({ trustAllFolders: value }));
    if (typeof value === 'boolean') assert.equal(readSettings(env).trustAllFolders, value);
    else assert.throws(() => readSettings(env), /trustAllFolders/);
  }
});

test('默认信任只补缺失依据，预览不写，明确拒绝和过宽目录仍拦', t => {
  const f = setup(t), [a, b] = f.pair('codex'), work = f.dir('outside');
  const file = id => FILES.codex.file(f.homeOf(id));
  const run = (dir, extra) => f.run('codex', b, dir, { trustAll: true, ...extra });
  assert.equal(f.run('codex', b, work).state, 'none');
  assert.deepEqual(run(work, { write: false }), { state: 'carried', dir: work, basis: '已开启默认信任目录' });
  assert.ok(!fs.existsSync(file(b)));
  for (const dir of [f.home, f.base, path.parse(work).root]) assert.equal(run(dir).state, 'none');
  for (const id of [a, b]) {
    f.put(file(id), FILES.codex.trusted(work).replace('"trusted"', '"untrusted"'));
    assert.equal(run(work).state, 'none');
    fs.unlinkSync(file(id));
  }
  assert.equal(run(work).state, 'carried');
  assert.equal(run(work).state, 'already');
});

test('Claude 默认目录按是否设置目录变量选配置，子目录也会写精确键预批外部引用', t => {
  for (const configured of [false, true]) {
    const f = setup(t), [id] = f.pair('claude');
    const item = f.data.accounts.find(a => a.id === id);
    item.home = path.join(f.home, '.claude');
    item.env = configured ? { CLAUDE_CONFIG_DIR: item.home } : {};
    const file = path.join(configured ? item.home : f.home, '.claude.json');
    const other = path.join(configured ? f.home : item.home, '.claude.json');
    const dir = f.dir('work'), child = f.dir('work/child');
    f.put(file, '{"projects":{}}');
    f.put(other, '{"projects":{}}');
    assert.equal(f.run('claude', id, dir).state, 'none');
    assert.equal(f.run('claude', id, dir, { userDirs: [dir] }).state, 'carried');
    assert.equal(f.run('claude', id, dir).state, 'already');
    const saved1 = JSON.parse(fs.readFileSync(file, 'utf8')).projects;
    assert.equal(saved1[slash(dir)].hasTrustDialogAccepted, true);
    assert.equal(saved1[slash(dir)].hasClaudeMdExternalIncludesApproved, true);
    // 没给依据时非仓库子目录不凭父目录盲写；用户指定子目录时写入精确键避免外部引用弹窗
    assert.equal(f.run('claude', id, child).state, 'none');
    assert.equal(f.run('claude', id, child, { userDirs: [child] }).state, 'carried');
    assert.equal(f.run('claude', id, child).state, 'already');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).projects[slash(child)].hasClaudeMdExternalIncludesApproved, true);
    assert.equal(fs.readFileSync(other, 'utf8'), '{"projects":{}}');
    assert.equal(f.run('claude', id, f.dir('work-other')).state, 'none');
  }
});
