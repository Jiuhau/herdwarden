// 隔离环境里的命令只能是自己带的假程序。窗口测试和另起一套 Herdr 的实测都用这一份。
//
//   cleanPath(bin)            只留系统、node、git、python 的目录，带着真 AI 客户端、Herdr、额度命令、adb 的目录去掉，假程序放最前
//   checkPath(value, ...roots)  PATH 里还找得到这几个目录以外的这些程序就报错
//   paneShell(root, home, value)  给另起的 Herdr 当 default_shell：Herdr 给新面板的 PATH 是从注册表取的，不是启动它时给的那份，
//                             所以面板用 Git Bash，它一启动就读隔离用户目录里的 .bashrc，在那里换成给定的 PATH、核对一遍，核对不过就退出
import fs from 'node:fs';
import path from 'node:path';

/** 找到真的就会动到用户东西的程序。 */
export const GUARDED = ['herdr', 'claude', 'codex', 'agy', 'kimi', 'ai-pool', 'adb', 'ldconsole', 'dnconsole', 'dnplayer', 'MuMuManager', 'wt'];
const RUNS = /^(.+?)(?:\.(?:exe|com|cmd|bat|ps1))?$/i, LOWER = GUARDED.map((name) => name.toLowerCase());
export const isGuarded = (file) => LOWER.includes(RUNS.exec(path.win32.basename(file))?.[1].toLowerCase());

export class RealThingError extends Error {}
/** 总闸装上以后在 globalThis 上留的记号，测试文件凭它认（guarded.mjs）。 */
export const INSTALLED = Symbol.for('herdwarden.real-guard');

const tidy = (file) => { const full = path.resolve(file); try { return fs.realpathSync.native(full).toLowerCase(); } catch { return full.toLowerCase(); } };
export const inside = (file, root) => { const a = tidy(file), b = tidy(root); return a === b || a.startsWith(b + path.sep); };

// 只认这几个目录里的，不认整个 C:\\Windows：Temp、Tasks 这些谁都能往里放程序
const SYSTEM = ['System32', 'SysWOW64', path.join('Microsoft.NET', 'Framework'), path.join('Microsoft.NET', 'Framework64')];
/** 是不是 Windows 自带的程序（或它们所在的目录）。 */
export const isSystem = (file) => SYSTEM.some((name) => inside(file, path.join(process.env.SystemRoot ?? 'C:\\Windows', name)));

const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const dirsOf = (value) => [...new Set(String(value ?? '').split(path.delimiter).map((dir) => dir.replaceAll('"', '').trim()).filter(Boolean))];
/** PATH 里能找到的这些程序，写全路径。 */
export const guardedOn = (value) => dirsOf(value).flatMap((dir) => list(dir).filter(isGuarded).map((name) => path.join(dir, name)));

export function checkPath(value, ...roots) {
  const found = guardedOn(value).filter((file) => !roots.some((root) => inside(file, root)));
  if (found.length) throw new RealThingError(`隔离环境的 PATH 里找得到真的程序，停下：${found.join('、')}`);
}

const TOOLS = /^(?:node|git|bash|python)\.exe$/i;
export function cleanPath(bin, value = process.env.PATH ?? process.env.Path) {
  const kept = [path.dirname(process.execPath), ...dirsOf(value)].filter((dir) => !guardedOn(dir).length
    && (isSystem(dir) || list(dir).some((name) => TOOLS.test(name))));
  return [bin, ...new Set(kept)].join(path.delimiter);
}

const bashFrom = (value) => {
  for (const dir of dirsOf(value).filter((name) => list(name).some((file) => /^git\.exe$/i.test(file)))) {
    for (let root = dir; root !== path.dirname(root); root = path.dirname(root)) { const file = path.join(root, 'usr', 'bin', 'bash.exe'); if (fs.existsSync(file)) return file; }
  }
  throw new Error('PATH 里的 git 旁边没有 usr\\bin\\bash.exe，做不了面板外壳');
};

/** 备好面板外壳，返回给 default_shell 用的程序。home 是面板里的用户目录（HOME），要在隔离目录里。 */
export function paneShell(root, home, value) {
  checkPath(value, root);
  if (!inside(home, root)) throw new RealThingError('面板里的用户目录不在隔离目录里：' + home);
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  fs.mkdirSync(home, { recursive: true });
  // 不能写成一个转手的小程序：Herdr 看见外壳下面还有程序在跑，就不肯在这个面板里起客户端
  // 只有 .bashrc 时 Git Bash 会打几行警告再自己补一份 .bash_profile；先放好，内容和它补的一样，登录式外壳也照样读到 .bashrc 里的核对
  fs.writeFileSync(path.join(home, '.bash_profile'), 'test -f ~/.profile && . ~/.profile\ntest -f ~/.bashrc && . ~/.bashrc\n');
  fs.writeFileSync(path.join(home, '.bashrc'), `isolated=$(/usr/bin/cygpath -u ${quote(path.resolve(root))}); bad=
within() { case "\${1,,}/" in "\${isolated,,}"/*) ;; *) bad=$2;; esac; }
for name in USERPROFILE APPDATA LOCALAPPDATA; do within "$(/usr/bin/cygpath -u "\${!name:-/}")" "$name=\${!name}"; done
[ -z "$HERDR_SOCKET_PATH" ] || within "$(/usr/bin/cygpath -u "$HERDR_SOCKET_PATH")" "HERDR_SOCKET_PATH=$HERDR_SOCKET_PATH"
export PATH=$(/usr/bin/cygpath -up ${quote(value)})
IFS=: read -ra dirs <<< "$PATH"
for dir in "\${dirs[@]}"; do for name in ${GUARDED.join(' ')}; do for ext in '' .exe .com .cmd .bat .ps1; do
  [ ! -f "$dir/$name$ext" ] || within "$dir/$name$ext" "$dir/$name$ext"
done; done; done
if [ -n "$bad" ]; then echo "面板里会碰到真的：$bad" | /usr/bin/tee -a "$isolated/blocked.log" >&2; exit 3; fi
unset isolated bad dirs dir name ext; unset -f within; PS1='$ '
`);
  return bashFrom(value);
}
