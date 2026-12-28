// 「让高优任务先用模拟器」是另一个项目的功能。公共脚本目录里装了它才有，没有就不提供这个工具。
import { shared } from '../../lib/bridge.mjs';

const other = await shared('mcp/window-dispatch/update-priority.mjs');
export const createContention = other?.createContention ?? null;
export const priorityTool = other?.priorityTool ?? null;
