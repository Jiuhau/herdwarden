// 从现有代码里读出对外接口。只读定义：不派活、不连调度程序。
import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KEEP = ['type', 'enum', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'uniqueItems', 'additionalProperties'];

/** 参数定义里去掉说明文字，只留会影响能不能调通的部分。 */
export function simplify(schema) {
  const out = Object.fromEntries(KEEP.filter((key) => schema[key] !== undefined).map((key) => [key, schema[key]]));
  if (schema.items) out.items = simplify(schema.items);
  if (schema.properties) out.properties = Object.fromEntries(Object.entries(schema.properties)
    .sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => [name, simplify(value)]));
  if (schema.required) out.required = [...schema.required].sort();
  return out;
}
const tools = (list) => Object.fromEntries([...list].sort((a, b) => a.name.localeCompare(b.name)).map((tool) => [tool.name, simplify(tool.inputSchema)]));

/** 和已开着的窗口取工具清单是同一条路：另起一个工作进程，只要清单。clean 是统一入口取的那份，不带停用的旧名。 */
function windowTools(dir, args = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(dir, 'worker.mjs'), [], { execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-1000); });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.once('message', (reply) => (reply.error ? reject(Error(reply.error)) : resolve(reply.value)));
    child.once('error', reject);
    child.once('exit', (code) => { clearTimeout(timer); reject(Error(`取不到窗口工具清单，退出码 ${code}。${errors}`)); });
    child.send({ name: '__list_tools', args });
  });
}

export function cliDefinition(file) {
  const probe = fileURLToPath(new URL('./probe-cli.mjs', import.meta.url));
  const options = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--import', pathToFileURL(probe).href, file], { windowsHide: true, encoding: 'utf8' }));
  const block = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n').match(/\nconst commands = \{\n([\s\S]*?)\n\};\n/)?.[1];
  if (!block) throw new Error('命令行里找不到命令表：' + file);
  const commands = [...block.matchAll(/^  (?:async )?'?([a-z][a-z-]*)'?\s*[:(]/gm)].map((match) => match[1]);
  return { commands: commands.sort(), options: Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b))) };
}

function quotaDefinition(file) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-quota-contract-'));
  const save = (name, value) => fs.writeFileSync(path.join(home, name), JSON.stringify(value));
  const env = { ...process.env, HERDWARDEN_HOME: home, AI_POOL_DIR: home,
    AGENTS_REGISTRY_FILE: path.join(home, 'accounts.json') };
  const run = args => execFileSync(process.execPath, args, { env, windowsHide: true, encoding: 'utf8' });
  try {
    save('quota-latest.json', { schema: 1, accounts: { sample: { status: 'ok', reason: null,
      observedAt: 1, source: 'fixture', windows: [], groups: null } } });
    save('quota-state.json', { schema: 1, accounts: { sample: { login: { auth: 'in' } } } });
    const probe = new URL('./probe-cli.mjs', import.meta.url).href;
    return {
      snapshotOptions: JSON.parse(run(['--import', probe, file, 'snapshot'])),
      storedRow: JSON.parse(run([file, 'snapshot', '--stored'])),
    };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** 取一段函数原文，缩进和空行不算。 */
function source(file, start) {
  const lines = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n').split('\n');
  const from = lines.findIndex((line) => line.trimStart().startsWith(start));
  if (from < 0) throw new Error(`${path.basename(file)} 里找不到 ${start}`);
  const indent = lines[from].length - lines[from].trimStart().length;
  const to = lines.findIndex((line, i) => i > from && line === ' '.repeat(indent) + '}');
  return lines.slice(from, to + 1).map((line) => line.trim()).filter((line) => line && !line.startsWith('//'));
}

// 拿这些样子的编号问统一入口会走哪个后端
const SAMPLES = ['0123abcd', '0123ABCD', '01234567-89ab-cdef-0123-456789abcdef', '0123ab', '0123abcde', '01234567-89ab', 'w1:p2',
  'X:\\交接\\项目\\日期-主题\\任务.md', '/交接/项目/任务.md', '项目\\任务.md'];

export async function collect({ scheduler, windowDir, bin, quota }) {
  const load = (file) => import(pathToFileURL(file).href);
  const { TOOLS } = await load(path.join(scheduler, 'mcp.mjs'));
  const { createControl } = await load(path.join(scheduler, 'agent-control.mjs'));
  const windows = await windowTools(windowDir);
  const control = createControl({ windowTools: await windowTools(windowDir, { clean: true }), background: {}, env: {} });
  const route = (task) => { try { return control.route('tasks', { task }).backend; } catch { return '拒绝'; } };
  return {
    tools: { agent_control: tools(control.tools), agent_tasks: tools(TOOLS), herdr_dispatch: tools(windows) },
    cli: cliDefinition(path.join(scheduler, 'cli.mjs')),
    quota: quotaDefinition(quota),
    ids: {
      routing: Object.fromEntries(SAMPLES.map((sample) => [sample, route(sample)])),
      backgroundPrefix: source(path.join(scheduler, 'lib', 'core.mjs'), '#task(id) {'),
      windowTaskPath: source(path.join(bin, 'dispatch-control.mjs'), 'function taskPath(task) {'),
    },
  };
}
