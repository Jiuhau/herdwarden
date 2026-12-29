// 出包时按这里写 plugin.json。里面没有本机的路径：命令指向包里的 entry.mjs，由它去找装好的管家。
export const ID = 'herdwarden';
export const PORT = 6840;
/** 接口的令牌放哪。和 src/pointer.mjs 的 FIXED_DIR 是同一个目录，中控台自己展开这个变量。 */
export const TOKEN = ['console', 'console-token'];
const PAGES = [
  { id: 'status', title: '额度', order: 10, slot: 'quota', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>' },
  { id: 'map', title: '工作台', order: 20, layout: 'fixed', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M9 6h6"/><path d="M6 9v5a4 4 0 0 0 4 4h5"/></svg>' },
  { id: 'dispatch', title: '派活', order: 30, icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2l-7 20-4-9-9-4z"/></svg>' },
];
// 比中控台默认的 15 秒慢的接口，和它们最多要多久
const SLOW = { '/cron': 45, '/wakeup': 45, '/tasks': 40, '/todo': 30, '/dispatch': 60, '/board': 40, '/board/save': 20, '/accounts': 30, '/window-map': 30, '/window-talk': 25, '/focus-window': 30,
  '/agents/open': 430, '/access/dispatch': 45, '/access/restore-schedule': 45, '/tasks/show': 35, '/tasks/process': 45, '/tasks/files': 300,
  '/tasks/say': 100, '/tasks/stop': 100, '/tasks/resume': 100, '/tasks/transfer': 30, '/tasks/takeover': 150, '/tasks/release': 60, '/tasks/permit': 60 };

export function manifest({ version, name = 'Herdwarden', port = PORT }) {
  const run = (action) => ({ command: ['node', 'console-plugin/entry.mjs', action] });
  return {
    id: ID,
    name,
    version,
    apiVersion: 1,
    description: `额度、工作台、派活三页由 ${name}${/[!-~]$/.test(name) ? ' ' : ''}提供。`,
    static: 'console-plugin/ui',
    pages: PAGES,
    provides: {
      addAgent: { page: 'status', hint: '点开始后会打开一个 Herdr 窗口，它在里面一直做到完。要你登录时，它会在那里告诉你。' },
      openTask: { page: 'map' },
      signIn: {},
    },
    tray: [{ label: '工作台', order: 10, page: 'map' }, { label: '刷新额度', order: 110, path: '/refresh' }],
    styles: ['pages.css'],
    scripts: ['quota.js', 'window-detail.js', 'work.js', 'workbench.js', 'board-steps.js', 'board-drag.js', 'board.js', 'dispatch.js', 'main.js'],
    api: { url: `http://127.0.0.1:${port}`, tokenFile: ['%LOCALAPPDATA%', 'Herdwarden', ...TOKEN].join('\\'),
      timeouts: Object.entries(SLOW).map(([path, seconds]) => ({ path, seconds })) },
    todo: { order: 10, own: true },
    alerts: { path: '/alerts', seconds: 3 },
    manage: { start: run('start'), stop: run('stop'), install: run('install'), update: run('install'), uninstall: run('uninstall'),
      health: { path: '/health' }, autostart: true },
  };
}
