// 适配器写没写全。能力要么不写（用到时回「这家还不支持」），写了就要把它离不开的几项一起写上，缺了一加载就说缺哪项。
const NEEDS = [
  ['id', 'label'],
  ['setup', 'setup.name', 'setup.how', 'setup.home', 'setup.quota', 'setup.extension', 'setup.capabilities', 'setup.models', 'setup.modelSource'],
  ['mcp', 'mcp.file', 'setup.home'],
  ['integration', 'integration.id'],
  ['sessionEnvInMcp', 'sessionEnv'],
  ['background', 'background.base', 'background.entry', 'background.args', 'background.tiers', 'background.takeover', 'background.notes'],
  ['sessions', 'sessions.files'],
  ['trust', 'trust.state', 'trust.write'],
  ['context', 'context.usage', 'context.hookFile|context.hookDirs', 'context.claim'],
  ['statusline', 'statusline.windows', 'statusline.account', 'statusline.observed', 'statusline.complete'],
  ['blocks', 'blocks.dir', 'blocks.file', 'blocks.session', 'blocks.hint', 'blocks.read', 'blocks.model'],
  // 没写 process 的，它自己的程序会被当成后台进程，窗口关不掉；没写 startup 的，停在信任、登录提示上认不出
  ['window.open', 'window.args|window.prepare', 'window.naming', 'window.process', 'window.startup'],
  ['window.process', 'window.process.exe'],
  ['window.naming', 'window.naming.read', 'window.naming.queued|window.naming.typed|window.naming.apply'],
  ['window.naming.queued', 'window.naming.pendingFile', 'sessionEnv'],
  ['window.composer', 'window.composer.marker', 'window.composer.blank', 'window.userText'],
  ['window.pushKeys', 'window.composer.whileBusy', 'window.queueLogged|window.waitingFor'],
  ['window.busySteers', 'window.composer.whileBusy', 'window.waitingFor'],
  ['window.queueLogged', 'window.composer.whileBusy', 'window.composer.queuedHint'],
  // 投没投到、旧窗有没有新输入都靠会话记录核，缺了会误关窗口
  ['window.handoff', 'window.args|window.resolve', 'window.naming', 'window.composer', 'window.said', 'window.input', 'window.reply', 'window.settings|window.settingsInCache',
    'window.process', 'window.queueLogged|window.queued', 'sessionEnv', 'sessions'],
  ['window.handoff.detaches', 'window.handoff.assertIdle'],
  ['window.handoff.effortByModel', 'window.effortsOf', 'window.launchEnv'],
];
const at = (agent, place) => place.split('.').reduce((o, key) => o?.[key], agent);

/** 缺的几项，写全了是空数组。 */
export const missingParts = (agent) => NEEDS.filter(([on]) => at(agent, on)).flatMap(([on, ...needs]) => needs
  .filter((need) => need.split('|').every((place) => at(agent, place) === undefined)).map((need) => `写了 ${on} 就要写 ${need.replaceAll('|', ' 或 ')}`));
export function checkAgent(agent) {
  if (!agent?.id) throw new Error('src/agents：有一家的适配器没写 id');
  const missing = missingParts(agent);
  if (missing.length) throw new Error(`src/agents：${agent.label ?? agent.id} 的适配器没写全，${missing.join('；')}`);
  return agent;
}
