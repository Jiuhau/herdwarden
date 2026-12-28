// 给人看的名字。缺省 Herdwarden，想换就在数据目录放 name.json：{ "name": "…" }。
// 单独一个文件，不往 config.json 加键：旧代码读到不认识的项会整个报错。
import fs from 'node:fs';
import path from 'node:path';
import { managerHome } from './channel.mjs';

export function displayName(env = process.env, home = managerHome(env)) {
  try {
    const { name } = JSON.parse(fs.readFileSync(path.join(home, 'name.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (typeof name === 'string' && name.trim()) return name;
  } catch {} // 名字读不到不该挡住别的事
  return 'Herdwarden';
}

/** 报错前缀沿用显示名；what 是「安装」这类后缀，英文名后面空一格。 */
export function tag(what = '', env, home) {
  const name = displayName(env, home);
  return `[${name}${what && /[!-~]$/.test(name) ? ' ' : ''}${what}]`;
}
