// 不归本项目、但窗口管理要用的几样东西。公共脚本目录里有就用那边的（和各家钩子是同一份），
// 没有就用自带的简化版。旁边同名的小文件（如 bin/claude-accounts.mjs）负责挑一份，引用写法不用改。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { agentsFile } from './settings.mjs';

export const fromAgents = (name) => import(pathToFileURL(agentsFile(name)).href);
/** 公共脚本目录里有这个文件就引用它，没有返回 null。文件在但加载出错照样抛出。 */
export const shared = async (name) => (fs.existsSync(agentsFile(name)) ? fromAgents(name) : null);
/** 第三方包，用公共脚本目录里窗口工具外壳装的那份；没装返回 null。 */
export function packageFromAgents(name) {
  const shell = agentsFile('mcp/window-dispatch/server.mjs');
  return fs.existsSync(shell) ? createRequire(shell)(name) : null;
}
