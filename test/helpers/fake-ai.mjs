// 安装向导测试和走查用的假 AI、假 Herdr。
//   mcp add / remove 按各家真客户端的做法改配置文件；其他参数原样打印，方便核对入口有没有传对。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

function mcpJson(file, op, name, entry) {
  const data = JSON.parse(read(file) || '{}');
  data.mcpServers ??= {};
  if (op === 'add') data.mcpServers[name] = entry; else delete data.mcpServers[name];
  write(file, JSON.stringify(data, null, 2) + '\n');
}

function mcp(client, args) {
  const op = args[0], rest = args.slice(1).filter((a, i, all) => a !== '--' && a !== '--scope' && all[i - 1] !== '--scope');
  const [name, command, ...commandArgs] = rest, entry = { command, args: commandArgs };
  if (client === 'claude') return mcpJson(path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json'), op, name, entry);
  if (client === 'agy') return mcpJson(path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'), op, name, entry);
  const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
  const section = `\n[mcp_servers.${name}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(commandArgs)}\n`;
  if (op === 'add') write(file, read(file) + section);
  else write(file, read(file).replace(new RegExp(`\\n\\[mcp_servers\\.${name}\\]\\n(?:(?!\\[).*\\n)*`), ''));
}

export function client(name) {
  const args = process.argv.slice(2);
  if (args[0] === 'mcp') return mcp(name, args.slice(1));
  const env = process.env;
  const stdin = env.FAKE_STDIN ? fs.readFileSync(0, 'utf8') : null;
  process.stdout.write('FAKE ' + JSON.stringify({ name, args, stdin, socket: env.HERDR_SOCKET_PATH ?? null,
    gateway: env.HERDWARDEN_GATEWAY ?? null }) + '\n');
  process.stderr.write('fake-stderr\n');
  process.exitCode = Number(env.FAKE_EXIT || 0);
}

/** 假 Herdr 只认 integration：状态写在账号目录里的一个标记文件上。 */
export function herdr(args) {
  const homes = { claude: ['CLAUDE_CONFIG_DIR', '.claude'], codex: ['CODEX_HOME', '.codex'], kimi: ['KIMI_CODE_HOME', '.kimi-code'], 'antigravity-cli': [null, '.gemini'] };
  const file = (id) => { const [variable, dir] = homes[id]; return path.join((variable && process.env[variable]) || path.join(os.homedir(), dir), 'herdr-agent-state.ps1'); };
  const [part, op, id] = args;
  if (part !== 'integration') throw new Error('假 Herdr 只认 integration');
  if (op === 'status') for (const each of Object.keys(homes)) console.log(`${each}: ${fs.existsSync(file(each)) ? 'current (v1)' : 'not installed'} (${file(each)})`);
  else if (op === 'install') write(file(id), 'fake\n');
  else fs.rmSync(file(id), { force: true });
}

const slashed = (file) => file.replaceAll('\\', '/');

/**
 * 在 bin 里放一个和 npm 全局安装一样样子的假客户端：命令提示符、PowerShell、Git Bash 各一个转手脚本。
 * script 换掉默认的正文，node 写死解释器（不靠 PATH 找）。
 */
export function npmClient(bin, name, { script, node = 'node' } = {}) {
  const lib = path.join(bin, 'node_modules', `fake-${name}`);
  write(path.join(lib, 'cli.js'), script ?? `import(${JSON.stringify(import.meta.url)}).then((fake) => fake.client(${JSON.stringify(name)}));\n`);
  const target = `node_modules\\fake-${name}\\cli.js`;
  write(path.join(bin, `${name}.cmd`), ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', `  SET "_prog=${node}"`, '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`, ''].join('\r\n'));
  write(path.join(bin, name), `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node "$basedir/${slashed(target)}" "$@"\n`);
  write(path.join(bin, `${name}.ps1`), `$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& node "$basedir/${slashed(target)}" $args\nexit $LASTEXITCODE\n`);
}

/** 假 Herdr 做成 herdr.cmd，返回它的路径。 */
export function fakeHerdr(dir) {
  const script = path.join(dir, 'herdr.mjs');
  write(script, `import { herdr } from ${JSON.stringify(import.meta.url)};\nherdr(process.argv.slice(2));\n`);
  write(path.join(dir, 'herdr.cmd'), `@echo off\r\nchcp 65001 >nul\r\n"${process.execPath}" "${script}" %*\r\n`);
  return path.join(dir, 'herdr.cmd');
}
