// 给人看的文档里指向本仓库文件的链接：指向的东西必须也在同一批里。出安装包和导出公开版都照这一份查。
import path from 'node:path';

/** 代码里写的链接样子不算。 */
const prose = (text) => text.replace(/^ {0,3}(```|~~~)[\s\S]*?^ {0,3}\1/gm, '').replace(/`[^`\n]*`/g, '');

/** names 是这一批里的全部文件，read(名字) 给内容。返回断掉的链接，一条一句「哪份文档 → 写的链接」。 */
export function brokenLinks(names, read) {
  const have = new Set(names), dirs = new Set();
  for (const name of names) for (let at = path.posix.dirname(name); at !== '.'; at = path.posix.dirname(at)) dirs.add(at);
  const broken = [];
  for (const name of names.filter((x) => x.endsWith('.md'))) {
    for (const [, link] of prose(String(read(name))).matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
      if (/^([a-z][a-z0-9+.-]*:|#)/i.test(link)) continue;
      let to = link.split('#')[0];
      try { to = decodeURIComponent(to); } catch {}
      to = path.posix.join(path.posix.dirname(name), to).replace(/\/$/, '');
      if (!have.has(to) && !dirs.has(to)) broken.push(`${name} → ${link}`);
    }
  }
  return broken;
}
