#!/usr/bin/env python3
"""公开前查一遍仓库里有没有个人内容。只读。

    python scripts/scan.py                  查公开版会带上的文件
    python scripts/scan.py --words 文件      指定个人词表
    python scripts/scan.py --all            连不进公开版的文件一起查

查三类：通用样式（邮箱、用户目录、盘符路径、内网地址、令牌、私钥）；本机的 Windows 用户名和 git 的
用户名、邮箱（现场读，不写进仓库）；个人词表。词表放仓库外，默认 `%APPDATA%\\Herdwarden\\scan-words.txt`
（其他系统 `~/.config/herdwarden/`），也可以用环境变量 HERDWARDEN_SCAN_WORDS 指。格式，一行一条：

    某个账号名                 按文字查，不分大小写
    re:某个正则                按正则查
    # 注释

不进公开版的文件列在 scripts/public-exclude.txt。确认可以公开的命中写在 scripts/scan-allow.txt：
`文件通配 | 命中内容要匹配的正则 | 理由`。只查现在的文件，不查 git 历史：公开时另开新仓库，
用 `node scripts/export.mjs <目录>` 导出。退出码：0 没有命中，1 有命中，2 没跑成。
"""
import argparse
from fnmatch import fnmatch
import os
from pathlib import Path
import re
import subprocess
import sys

REPO = Path(__file__).resolve().parent.parent
PATTERNS = {
    "邮箱": r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.(?:com|cn|net|org|io)\b",
    "用户目录": r"(?i)(?:[a-z]:(?:\\+|/)+users|(?<![\w.~-])/(?:[a-z]/)?users|(?<![\w.~-])/home)(?:\\+|/)+(?![<%$*{])[A-Za-z0-9_.-]+",
    "盘符路径": r"(?i)(?<![A-Za-z])[d-z]:(?:\\+|/)[^\s\"'`<>|，。；、：）)\]}]+",
    "内网地址": r"\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b",
    "令牌": r"\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AIza[0-9A-Za-z_-]{30,}"
          r"|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})",
    "私钥": r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
}


def git(*args):
    hidden = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
    return subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, encoding="utf-8", **hidden).stdout


def lines(file):
    if not file.is_file():
        return []
    return [line.strip() for line in file.read_text(encoding="utf-8-sig").splitlines()
            if line.strip() and not line.lstrip().startswith("#")]


def default_words():
    given = os.environ.get("HERDWARDEN_SCAN_WORDS")
    if given:
        return Path(given)
    base = os.environ.get("APPDATA") if os.name == "nt" else os.environ.get("XDG_CONFIG_HOME")
    root = Path(base or Path.home() / ".config")
    return root / ("Herdwarden" if os.name == "nt" else "herdwarden") / "scan-words.txt"


def identity():
    """本机身份。太短或太常见的不查，免得满屏误报。"""
    origin = git("remote", "get-url", "origin").strip()
    match = re.fullmatch(
        r"(?:https?://github\.com/|ssh://git@github\.com/|git@github\.com:)"
        r"([a-z0-9-]+)/[a-z0-9_.-]+/?", origin, re.I)
    owner = match.group(1).casefold() if match else None

    values = [os.environ.get("USERNAME") or os.environ.get("USER") or ""]
    for scope in ((), ("--global",)):
        name = git("config", *scope, "user.name").strip()
        if name.casefold() != owner:
            values.append(name)
        values.append(git("config", *scope, "user.email").strip())
    return [v for v in dict.fromkeys(values)
            if len(v) >= (2 if not v.isascii() else 4) and v.lower() not in ("user", "admin", "root", "administrator")]


def excluded(name, patterns):
    return any(name == p or name.startswith(p.rstrip("/") + "/") or fnmatch(name, p) for p in patterns)


def allow_rules():
    rules = []
    for row in lines(REPO / "scripts/scan-allow.txt"):
        glob, rest = row.split(" | ", 1)
        pattern, reason = rest.rsplit(" | ", 1)
        rules.append((glob, re.compile(pattern), reason))
    return rules


def scan(names, rules, allow=()):
    """返回 (命中, 放行条数)。文件名本身也查；png 截图只查文件名（画面要人看过），别的读不成文字的算命中。"""
    hits, allowed = [], 0
    for name in names:
        try:
            text = "" if name.lower().endswith(".png") and (REPO / name).is_file() else (REPO / name).read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        except (OSError, UnicodeError):
            hits.append(f"{name}: 读不成文字，要人工看")
            continue
        for number, line in enumerate([name, *text.splitlines()]):
            for label, pattern in rules:
                for found in pattern.finditer(line):
                    word = found.group()
                    if any(fnmatch(name, glob) and ok.search(word) for glob, ok, _ in allow):
                        allowed += 1
                    else:
                        hits.append(f"{name}:{number or '文件名'}: {label} {word[:100]}")
    return hits, allowed


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="公开前查个人内容")
    parser.add_argument("--words", help="个人词表")
    parser.add_argument("--only", help="只查这份清单里的文件，一行一个相对路径。出安装包时用")
    parser.add_argument("--all", action="store_true", help="连不进公开版的文件一起查")
    args = parser.parse_args(argv)
    path = Path(args.words) if args.words else default_words()
    try:
        rules = [(label, re.compile(pattern)) for label, pattern in PATTERNS.items()]
        rules += [("本机身份", re.compile(re.escape(value), re.I)) for value in identity()]
        if args.words and not path.is_file():
            raise OSError(f"词表不存在：{path}")
        words = lines(path)
        rules += [("词表", re.compile(w[3:] if w.startswith("re:") else re.escape(w), re.I)) for w in words]
        print(f"个人词表：{path}（{len(words)} 条）" if words else f"没有个人词表（{path}），账号名、项目名这类没查")
        # 已跟踪的加上还没提交、又没被忽略的
        names = sorted(filter(None, set(git("ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0"))))
        if not names:
            raise OSError("git 没列出文件")
        private = [] if args.all else lines(REPO / "scripts/public-exclude.txt")
        public = lines(Path(args.only)) if args.only else [n for n in names if not excluded(n, private)]
        hits, allowed = scan(public, rules, allow_rules())
    except (OSError, ValueError, re.error) as error:
        print(f"没跑成：{error}")
        return 2
    for line in hits:
        print(line)
    print(f"查了 {len(public)} 个文件（{'只查清单里的' if args.only else f'另有 {len(names) - len(public)} 个不进公开版'}），命中 {len(hits)}，白名单放行 {allowed}"
          + ("" if words else "。没扫个人词：没有词表，账号名、项目名这类要自己再看一遍"))
    return 1 if hits else 0


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(main())
