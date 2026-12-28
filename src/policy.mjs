// 管家判断模块。换规则就换掉这个文件，或启动时用 --policy 指向另一个导出 decide 的模块。
//
// decide({ method, category, params }) 返回（可以是 Promise）：
//   { action: 'forward' }                    放行，原样转给真正的 Herdr
//   { action: 'deny', reason, entry? }       拒绝，reason 和 entry 会回给调用方
// 抛错或返回别的内容，网关一律按拒绝处理。

// 每类写操作：做什么、正确入口。薄命令（cli-policy.mjs）也用这份说明。
export const GUIDE = {
  close: ['关闭面板、标签、工作区或会话', '关窗用 agent_control 的 close_window，用户明确要求关的窗口才关。'],
  server: ['启动、停止、更新 Herdr 或重载它的组件', 'Herdr 服务和版本由用户本人操作。AI 只能用 herdr server reload-config 重读配置。'],
  input: ['往面板发文字、按键或启动命令', '给已有任务补充说明用 agent_control 的 say，新任务用 dispatch。'],
  layout: ['新建、分屏、切焦点、移动或调整布局',
    '新任务用 agent_control 的 dispatch，默认后台；用户要自己接管的窗口用 mode:window 加 independent:true。只要工作树就用 git worktree。'],
  view: ['改面板的显示或操作方式', '只看内容用 herdr pane read，改显示由用户本人操作。'],
  plugin: ['安装、删除、启停或运行插件和集成', '插件和集成由用户本人维护，AI 只能查看列表。'],
  other_target: ['指定别的会话或机器（--session、--machine、--remote）', '去掉这个参数，只操作当前这个 Herdr。'],
  attach: ['打开 Herdr 界面或直接接入终端', '看状态用 herdr status、herdr pane list、herdr pane read；没在运行就告诉用户，由用户启动。'],
};

export function explain(category) {
  const [what, entry] = GUIDE[category] ?? ['做这项写操作', '用 agent_control 里对应的操作。'];
  return { action: 'deny', reason: `AI 不能直接用 Herdr 命令${what}`, entry };
}

export const decide = ({ category }) => explain(category);
