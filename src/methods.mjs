// Herdr 0.9.5（协议 22）的方法分类，来源是 `herdr api schema --json`，共 102 个方法。
// guarded 交给管家判断；其余原样转发。表里没有的方法算 unknown：转发并记日志。

export const GUARDED = {
  close: [
    'pane.close', 'tab.close', 'workspace.close', 'plugin.pane.close', 'popup.close',
    'worktree.remove', // 会连工作区一起关掉
  ],
  server: [
    'server.stop', 'server.live_handoff', 'server.reload_agent_manifests', 'server.ssh_agent.register',
  ],
  input: [
    'pane.send_text', 'pane.send_keys', 'pane.send_input', 'agent.send_keys', 'agent.prompt',
    'agent.start', // 在目标面板里敲启动命令
    'command.invoke', // 参数是不透明的命令编号，看不出会不会关窗，按写操作管
  ],
  // 新建、分屏、切焦点、移动、布局
  layout: [
    'workspace.create', 'workspace.focus', 'workspace.move', 'workspace.move_block', 'worktree.create', 'worktree.open',
    'tab.create', 'tab.focus', 'tab.move', 'agent.focus', 'pane.split', 'pane.swap', 'pane.move', 'pane.zoom',
    'pane.focus', 'pane.focus_direction', 'pane.resize', 'layout.apply', 'layout.set_split_ratio',
  ],
  // 改用户眼前面板的显示和操作方式
  view: [
    'pane.scroll', 'pane.clear', 'pane.edit_scrollback', 'pane.input.set', 'pane.link.activate',
    'agent.view.set', 'agent.view.clear',
  ],
  // 插件和集成的增删启停、运行
  plugin: [
    'integration.install', 'integration.uninstall', 'plugin.link', 'plugin.unlink', 'plugin.enable', 'plugin.disable',
    'plugin.action.invoke', 'plugin.pane.open', 'plugin.pane.focus',
  ],
};

export const FORWARDED = {
  query: [
    'ping', 'session.snapshot', 'server.agent_manifests', 'workspace.list', 'workspace.get', 'worktree.list',
    'tab.list', 'tab.get', 'agent.list', 'agent.get', 'agent.read', 'agent.explain', 'agent.wait',
    'pane.layout', 'pane.process_info', 'pane.neighbor', 'pane.edges', 'pane.list', 'pane.current', 'pane.get',
    'pane.read', 'pane.selection.read', 'pane.copy_motion', 'pane.copy_search', 'pane.link.resolve',
    'pane.wait_for_output', 'layout.export', 'events.subscribe', 'events.wait', 'integration.list',
    'plugin.list', 'plugin.action.list', 'plugin.log.list',
  ],
  report: [
    'pane.report_agent', 'pane.report_agent_session', 'pane.report_metadata', 'pane.clear_agent_authority',
    'pane.release_agent', 'workspace.report_metadata', 'client.window_title.set', 'client.window_title.clear',
    'client_shell.surface.set', 'notification.show', 'product_announcement.dismiss', 'release_notes.dismiss',
  ],
  rename: ['workspace.rename', 'tab.rename', 'agent.rename', 'pane.rename'],
  // 只重读 config.toml，不碰窗口、不停服务（用户 2026-12-22 放行）。server 的其他写操作仍在上面拦
  config: ['server.reload_config'],
};

const table = new Map();
for (const [guarded, groups] of [[true, GUARDED], [false, FORWARDED]]) {
  for (const [category, methods] of Object.entries(groups)) {
    for (const method of methods) table.set(method, { category, guarded });
  }
}

export const knownMethods = () => [...table.keys()];
export const classify = (method) => table.get(method) ?? { category: 'unknown', guarded: false };
