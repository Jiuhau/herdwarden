// 假的公共通知脚本：只记下来，不碰任何窗口
import fs from 'node:fs';
const log = (fn, m) => fs.appendFileSync(process.env.FAKE_NOTIFY_LOG, JSON.stringify({ fn, ...m }) + '\n');
export async function notifyWindow(m) { log('window', m); if (/炸/.test(m.text)) throw new Error('炸了'); if (/卡/.test(m.text)) await new Promise((r) => setTimeout(r, 60_000)); return { how: 'woke', detail: '' }; }
export async function toast(m) { log('toast', m); return true; }
