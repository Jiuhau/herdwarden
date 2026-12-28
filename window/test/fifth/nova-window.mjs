// 测试用的第五家的窗口：程序叫 nova.exe，面板前台是 nova.cmd，带一个自己的语言服务；屏幕是编的。
import { fromTail, settle } from './common.mjs';

const screen = {
  composer: { marker: /^nova\$/, blank: /^nova\$$/, covered: (text) => /Nova is updating/.test(text) },
  interruptHint: /^\[esc\] halt$/,
  queued: (text) => { const rows = [...text.matchAll(/^~ (.+)$/gm)].map((m) => m[1]); return rows.length ? { texts: rows } : null; },
  startup: { trust: [/Is this place safe\?/, /Yes, go on/], login: [/Log in to Nova/] },
};
export default {
  ...screen,
  process: { exe: /^nova\.exe$/i, startedBy: /^cmd\.exe$/i, helpers: [{ name: /^nova-lsp\.exe$/i }, { name: /^nova\.exe$/i, command: /--index-server$/ }] },
  userText: (row) => row.type === 'user' ? row.text : '',
  outcome: (row) => row.type === 'end' ? 'complete' : null,
};
