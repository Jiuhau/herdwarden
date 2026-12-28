// Forked afresh for every MCP call, so tool logic, schemas and validation always
// come from the files on disk. Older server shells send no `shell` number (see
// dispatch-retired.mjs), the oldest only {name,args}; keep both working.
import { createHash } from 'node:crypto';
import { candidates, launch, launchTools } from '../../bin/dispatch-launch.mjs';
import { controlHandlers, controlTools, wakeReportOwner } from '../../bin/dispatch-control.mjs';
import { manualActions, manualTools } from '../../bin/dispatch-manual.mjs';
import { compatTools, retiredCall } from '../../bin/dispatch-retired.mjs';
import { identifyWindow } from '../../bin/window-identity.mjs';
import { packageFromAgents } from '../../lib/bridge.mjs';
import { check as basicCheck } from '../../../scheduler/mcp.mjs';
import { pendingEvents } from './events.mjs';
import { createContention, priorityTool } from './update-priority.mjs';
import { windowMap, mapTool } from './window-map.mjs';

const LIST_TOOLS = '__list_tools'; // Same literal in server.mjs; never import this file.
const tools = [...launchTools, ...controlTools, ...manualTools, priorityTool, mapTool].filter(Boolean);
// 旧外壳（公共目录的 herdr_dispatch）按清单校验参数，清单里没有的名字直接回「未知工具」：给它的清单留着停用的名字和参数。
// 统一入口的自带外壳要 clean:true 那份，自己先认停用的调用。
const oldTools = compatTools(tools);
const toolsHash = createHash('sha256').update(JSON.stringify([tools, oldTools])).digest('hex');
const handlers = { ...controlHandlers, ...manualActions(), window_map: windowMap, candidates, dispatch: launch };

async function validate(name, args) {
  const tool = oldTools.find(t => t.name === name);
  if (!tool) throw Error('未知工具。');
  const Ajv = packageFromAgents('ajv')?.default;
  // 没装外壳带的校验包时用调度自带的那套（类型、必填、可选值、多余参数）
  if (!Ajv) return basicCheck({ ...tool.inputSchema, required: tool.inputSchema.required ?? [] }, args);
  const compiler = new Ajv({ allErrors: false, strict: false, ownProperties: true });
  const check = compiler.compile(tool.inputSchema);
  if (!check(args)) throw Error('参数有误：' + compiler.errorsText(check.errors));
}

/** 外壳每隔一会儿问一次：有没取的独立窗口回传就叫发起窗来取。 */
async function servicePending() {
  const actor = identifyWindow();
  if (!actor.verified || !actor.canDispatch) return [];
  const events = pendingEvents(actor);
  for (const event of events) if (await wakeReportOwner(event)) break; // 一轮只叫一次
  return events;
}

function updatePriority(args) {
  const service = createContention();
  if (args.action !== 'answer') return args.action === 'show' ? service.show(args.id) : service.contend(args);
  const actor = identifyWindow();
  if (!actor.verified) throw Error('答复窗口身份未核准');
  return service.answer(args, actor);
}

async function run(name, args, shell) {
  if (name === LIST_TOOLS) return args?.clean ? tools : oldTools;
  if (name === 'servicePending') return servicePending();
  // 后台任务先由 launch 自己回「后台任务不能再派活」
  const retired = process.env.AGENT_TASK_ID ? null : retiredCall(name, args);
  if (retired) throw Error(retired);
  if (priorityTool && name === priorityTool.name) return updatePriority(args);
  if (!Object.hasOwn(handlers, name)) throw Error('未知工具。');
  return name === 'dispatch' ? launch(args, { shell }) : handlers[name](args);
}

process.once('message', async ({ name, args, validate: wantsCheck, shell }) => {
  let reply;
  try {
    if (wantsCheck) await validate(name, args);
    reply = { value: await run(name, args, shell), toolsHash };
  } catch (e) { reply = { error: String(e.message || e).slice(0,1500), toolsHash }; }
  if (process.connected) process.send(reply, () => process.disconnect());
});
